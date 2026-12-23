'use strict';
// #954 (spec 53): the host list and its rules, the config a run gets, and one session's calls over faked programs. What the installed ssh
// really does with all this was measured (spec 53, "Measured"), not here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createSshHosts, checkHost } = require('../src/app/ssh-hosts');
const { createSshExec, createKeeper, failureOf } = require('../src/app/ssh-exec');
const { createSshService, visible } = require('../src/app/ssh-service');
const { run, SSH_TOOL_NAMES } = require('../src/servers/ssh-tools');
const { appToolStep } = require('../src/backends/flow-app-tools');

const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGl4';
const own = (over) => ({ name: 'web', kind: 'own', address: 'host.example.org', user: 'deploy', key: { type: 'agent', publicKey: PUB, comment: 'me' }, projects: 'all', ...over });
const dir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ssh-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('nothing that could become an option or a config line passes the rules', () => {
  assert.equal(checkHost(own()).host.port, 22);
  for (const bad of [{ address: '-oProxyCommand=x' }, { address: 'a b' }, { address: 'a\nProxyCommand x' }, { address: '' }, { user: '-l' }, { user: 'a b' }, { user: '' }, { port: 0 }, { port: '22x' }, { port: 70000 },
    { name: '' }, { name: '-x' }, { name: 'a\nb' }, { jump: 'web' }, { key: {} }, { key: { type: 'agent', publicKey: 'ssh-rsa AAAA" -o x' } }, { key: { type: 'file', path: 'relative' } }, { key: { type: 'file', path: path.resolve('/a"b') } },
    { kind: 'config', alias: '-F' }, { kind: 'config', alias: 'a*' }, { kind: 'config', alias: '' }]) assert.ok(checkHost(own(bad)).error, JSON.stringify(bad));
  assert.ok(checkHost(own({ address: '2001:db8::1' })).host);
  assert.deepEqual(Object.keys(checkHost(own({ kind: 'config', alias: 'box' })).host).sort(), ['alias', 'askEvery', 'id', 'kind', 'name', 'production', 'projects']);
  assert.equal(checkHost(own({ production: true })).host.askEvery, true, 'a production host asks every time');
  assert.equal(checkHost(own({ production: true, askEvery: false })).host.askEvery, false, 'unless the user says otherwise');
});

function store() {
  const projects = new Map();
  let global = { other: 1 };
  const hosts = createSshHosts({ getGlobalSettings: () => global, mergeGlobalSettings: (p) => { global = { ...global, ...p }; }, getProjectBlob: (o) => projects.get(o), persistProjectBlob: (o, v) => projects.set(o, v), projectOwners: () => [...projects.keys()] });
  return { hosts, projects, global: () => global, setGlobal: (g) => { global = g; } };
}
const P1 = path.resolve('/work/one');
const P2 = path.resolve('/work/two');

test('a project sees its own hosts only, and an unknown name looks like another project\'s', () => {
  const s = store();
  const a = s.hosts.save(own({ projects: [P1] }));
  s.hosts.save(own({ name: 'everyone' }));
  assert.equal(a.ok, true);
  assert.deepEqual(s.hosts.forProject(P1).map((h) => h.name), ['web', 'everyone']);
  assert.deepEqual(s.hosts.forProject(path.join(P1, '.claude', 'worktrees', 'x')).map((h) => h.name), ['web', 'everyone']);
  assert.deepEqual(s.hosts.forProject(P2).map((h) => h.name), ['everyone']);
  assert.equal(s.hosts.find(P2, 'web'), null);
  assert.equal(s.hosts.find(P1, ' WEB ').name, 'web');
  assert.match(s.hosts.save(own({ name: 'Web' })).error, /has that name/);
});

test('"always" holds for a project or everywhere, and ends when the host leads somewhere else', () => {
  const s = store();
  const { id } = s.hosts.save(own());
  const host = () => s.hosts.byId(id);
  s.hosts.setAllowed({ projectPath: P1, id });
  assert.deepEqual([s.hosts.isAllowed(host(), P1), s.hosts.isAllowed(host(), P2)], [true, false]);
  s.hosts.save({ ...host(), name: 'renamed' });
  assert.equal(s.hosts.isAllowed(host(), P1), true, 'a new name is the same host');
  s.hosts.setAllowed({ id });
  s.hosts.save({ ...host(), address: 'other.example.org' });
  assert.deepEqual([s.hosts.isAllowed(host(), P1), s.hosts.isAllowedEverywhere(host())], [false, false]);
  assert.equal(s.global().other, 1);
});

test('jump hosts have to exist, have an address and lead nowhere in a circle; one in use stays', () => {
  const s = store();
  const a = s.hosts.save(own({ name: 'a' })).id;
  const b = s.hosts.save(own({ name: 'b', jump: a })).id;
  assert.match(s.hosts.save(own({ name: 'a', id: a, jump: b })).error, /circle/);
  assert.match(s.hosts.save(own({ name: 'a', id: a, jump: a })).error, /circle/);
  assert.match(s.hosts.remove(a).error, /"b" uses it/);
  const c = s.hosts.save(own({ name: 'c', kind: 'config', alias: 'box' })).id;
  assert.match(s.hosts.save(own({ name: 'd', jump: c })).error, /own address/);
});

test('a list edited by hand is read through the same rules', () => {
  const s = store();
  s.setGlobal({ sshHosts: [{ ...own(), id: 'h-0123456789ab' }, { ...own({ name: 'x', address: '-oX' }), id: 'h-0123456789ac' }, { ...own({ name: 'no id' }) }, 5] });
  assert.deepEqual(s.hosts.list().map((h) => h.name), ['web']);
});

// ----- the programs -----

function programs(t, script) {
  const data = dir(t);
  const home = dir(t);
  const calls = [];
  const exec = createSshExec({
    dataDir: data, home, platform: 'linux', settings: () => ({ sshPath: path.resolve('/opt/ssh') }), env: () => ({ PATH: '', SSH_ASKPASS: 'x' }),
    spawn: (file, args, options) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 999999, kill() { this.killed = true; setImmediate(() => child.emit('close', null)); } });
      const conf = args[args.indexOf('-F') + 1];
      const call = { file: path.basename(file), args, options, config: fs.existsSync(conf) ? fs.readFileSync(conf, 'utf8') : '' };
      calls.push(call);
      setImmediate(() => { const r = script(call) || {}; if (r.out) child.stdout.emit('data', Buffer.from(r.out)); if (r.err) child.stderr.emit('data', Buffer.from(r.err)); if (r.code !== undefined) child.emit('close', r.code); });
      return child;
    },
  });
  return { exec, calls, data, home };
}

test('an own host runs over a config of its own with one key, and nothing stays behind', async (t) => {
  const p = programs(t, () => ({ code: 0, out: 'hi' }));
  const target = { ...checkHost(own({ jump: 'h-0123456789ab' })).host, id: 'h-aaaaaaaaaaaa' };
  const jump = { ...checkHost(own({ name: 'gate', address: 'gate.example.org', user: 'g', port: 2222 })).host, id: 'h-0123456789ab' };
  const r = await p.exec.ssh([target, jump], 'ls "$HOME"').done;
  assert.equal(r.out, 'hi');
  const [c] = p.calls;
  assert.deepEqual([c.args[2], ...c.args.slice(4)], ['-E', '--', 'sb-host', 'ls "$HOME"'], 'the command is one argument, as it was given');
  assert.match(c.config, /Host sb-host\n {2}HostName host\.example\.org\n {2}Port 22\n {2}User deploy\n {2}IdentityFile "[^"]+\.pub"\n {2}IdentitiesOnly yes\n {2}ProxyCommand "[^"]+ssh" -F "[^"]+\.conf" -E "[^"]+\.log" -W \[%h\]:%p sb-jump1/);
  assert.match(c.config, /Host sb-jump1\n {2}HostName gate\.example\.org\n {2}Port 2222/);
  for (const line of ['BatchMode yes', 'StrictHostKeyChecking yes', 'ForwardAgent no', 'PermitLocalCommand no']) assert.ok(c.config.includes(line), line);
  assert.equal(c.options.env.SSH_ASKPASS, undefined);
  assert.equal(c.options.cwd, path.join(p.data, 'ssh'), 'never the project');
  assert.deepEqual(fs.readdirSync(path.join(p.data, 'ssh')), []);
});

test('a host of the user\'s config keeps the checks on the command line', async (t) => {
  const p = programs(t, () => ({ code: 0 }));
  await p.exec.ssh([{ ...checkHost(own({ kind: 'config', alias: 'box' })).host, id: 'h-aaaaaaaaaaaa' }], 'true').done;
  const { args } = p.calls[0];
  assert.equal(args[1], path.join(p.home, '.ssh', 'config'));
  for (const o of ['StrictHostKeyChecking=yes', 'BatchMode=yes', 'RemoteCommand=none', 'ForwardAgent=no']) assert.ok(args.includes(o), o);
  assert.deepEqual(args.slice(-3), ['--', 'box', 'true']);
});

test('a connection that drops during a command is ssh\'s failure, with either exit code; another ssh inside the command is not', async (t) => {
  const h = { ...checkHost(own()).host, id: 'h-aaaaaaaaaaaa' };
  const end = async (code, err, host = h) => { const r = await programs(t, () => ({ code, err })).exec.ssh([host], 'x').done; return [r.code, r.own, r.err]; };
  const line = 'Connection to host.example.org closed by remote host.';
  for (const code of [255, 4294967295]) assert.deepEqual(await end(code, `warn\r\n${line}\r\n`), [255, line, 'warn']);
  assert.deepEqual(await end(255, 'Connection to inner closed by remote host.'), [255, '', 'Connection to inner closed by remote host.']);
  assert.equal((await end(255, line, { ...checkHost(own({ kind: 'config', alias: 'box' })).host, id: 'h-aaaaaaaaaaaa' }))[1], line);
  assert.equal(failureOf(line).kind, 'cut');
});

test('a remote name to download is taken as it is written', async (t) => {
  const p = programs(t, () => ({ code: 0 }));
  const h = { ...checkHost(own()).host, id: 'h-aaaaaaaaaaaa' };
  await p.exec.copy([h], 'down', '/tmp/x', '/var/a*[1].log').done;
  assert.equal(p.calls[0].args[0], '-s', 'never the old protocol: it runs the path through the shell');
  assert.deepEqual(p.calls[0].args.slice(-2), ['sb-host:/var/a\\*\\[1\\].log', '/tmp/x']);
  await p.exec.copy([h], 'up', '/tmp/x', '/var/a*.log').done;
  assert.deepEqual(p.calls[1].args.slice(-2), ['/tmp/x', 'sb-host:/var/a*.log']);
});

test('long output keeps its start and its end, and ssh\'s own failures are told apart', () => {
  const k = createKeeper();
  k.push(Buffer.from('start'));
  for (let i = 0; i < 100; i++) k.push(Buffer.alloc(1000, 120));
  k.push(Buffer.from('end'));
  assert.match(k.text(), /^start.*\n\[cut: \d+ bytes\]\n.*end$/s);
  assert.equal(failureOf('@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @ ... Host key verification failed.').kind, 'changed');
  assert.equal(failureOf('No ED25519 host key is known for x and you have requested strict checking.').kind, 'unknown');
  assert.equal(failureOf('u@h: Permission denied (publickey).').kind, 'denied');
  assert.equal(failureOf('something else'), null);
});

// ----- a session's calls -----

function service(t, { answers = [], known = true, result = {}, host = {}, answerMs } = {}) {
  const project = fs.realpathSync(dir(t));
  const s = store();
  const saved = s.hosts.save(own(host));
  assert.ok(saved.ok, saved.error);
  const log = { asked: [], recorded: [], ran: [], remembered: [], checks: 0 };
  const ended = [];
  const exec = {
    userSsh: path.join(project, '.ssh'),
    appData: path.join(project, 'app-data'),
    checkKey: async () => { log.checks += 1; return (known === true ? { ok: true } : { failure: failureOf(known) }); },
    hostKey: async () => ({ line: 'x ssh-ed25519 AAAA', type: 'ssh-ed25519', fingerprint: 'SHA256:abc' }),
    remember: (l) => log.remembered.push(l),
    ssh: (chain, command) => { log.ran.push(command); return program(); },
    copy: (chain, direction, here, there) => { log.ran.push([direction, path.relative(project, here), there]); return program(); },
  };
  const program = () => { let end; const done = result.never ? new Promise((r) => { end = r; }) : Promise.resolve({ code: 0, out: 'fine', err: '', own: '', ended: '', failed: '', ...result }); return { done, peek: () => ({ out: 'so far', err: '' }), end: (why) => { ended.push(why); end({ code: null, out: '', err: '', ended: why, failed: '' }); } }; };
  const consent = { forSession: () => { const kept = new Map(); return { ask: async (q) => { if (!q.every && kept.has(q.subject)) return { ok: kept.get(q.subject), answer: kept.get(q.subject) ? 'earlier' : 'denied-earlier' }; log.asked.push(q); const a = await answers.shift(); if (!q.every) kept.set(q.subject, a !== 'deny'); if (a === 'always') q.always[0].write(); return { ok: a !== 'deny', answer: a === 'once' && q.every ? 'allowed' : a, scope: 'project' }; }, release() {} }; } };
  const svc = createSshService({ hosts: s.hosts, exec, consent, record: (...a) => log.recorded.push(a), isForeignNetworkFile: () => false, answerMs });
  const ssh = svc.forSession({ tag: 't', projectPath: project, sessionId: () => 's1', getWindow: () => null });
  const call = async (name, args) => { const r = await run(name, args, { ssh }); return { error: r.isError === true, text: r.content[0].text }; };
  return { call, log, project, hosts: s.hosts, id: saved.id, ssh, ended };
}

test('the first use asks, a no holds, and no address, user or key reaches the agent', async (t) => {
  const h = service(t, { answers: ['deny'] });
  const list = await h.call('sshHosts');
  assert.equal(list.text, '- web: asks the user on first use');
  const first = await h.call('sshRun', { host: 'web', command: 'ls' });
  assert.equal(first.error, true);
  assert.match(first.text, /did not allow "web"/);
  await h.call('sshRun', { host: 'web', command: 'ls' });
  assert.equal(h.log.asked.length, 1);
  assert.deepEqual(h.log.ran, []);
  assert.deepEqual(h.log.recorded, [['s1', 'ssh-permission', 'SSH asked: denied', 'web']]);
  assert.match((await h.call('sshRun', { host: 'other', command: 'ls' })).text, /no such SSH host/);
});

test('"once" ends when the host leads somewhere else', async (t) => {
  const h = service(t, { answers: ['once', 'deny'] });
  await h.call('sshRun', { host: 'web', command: 'a' });
  await h.call('sshRun', { host: 'web', command: 'b' });
  assert.equal(h.log.asked.length, 1);
  assert.ok(h.hosts.save({ ...h.hosts.byId(h.id), address: 'other.example.org' }).ok);
  assert.equal((await h.call('sshRun', { host: 'web', command: 'c' })).error, true);
  assert.equal(h.log.asked.length, 2);
  assert.deepEqual(h.log.ran, ['a', 'b']);
});

test('an allowed host runs the command; the record holds the result and not the command', async (t) => {
  const h = service(t, { answers: ['always'], result: { code: 3, out: 'o', err: 'e' } });
  const r = await h.call('sshRun', { host: 'web', command: 'echo hunter2' });
  assert.deepEqual([r.error, r.text], [false, 'Exit code: 3\n\nOutput:\no\n\nError output:\ne']);
  assert.equal(h.hosts.isAllowed(h.hosts.byId(h.id), h.project), true);
  assert.deepEqual(h.log.recorded.at(-1), ['s1', 'ssh-run', 'SSH web: command, exit 3', '']);
  assert.ok(!JSON.stringify(h.log.recorded).includes('hunter2'));
});

test('a host that asks every time shows the whole command, with hidden characters spelled out, and remembers nothing', async (t) => {
  const h = service(t, { answers: ['once', 'deny'], host: { production: true } });
  h.hosts.setAllowed({ id: h.id });
  const command = `rm ${'x'.repeat(3000)}\u202e\u0007`;
  assert.equal((await h.call('sshRun', { host: 'web', command })).error, false);
  assert.ok(h.log.asked[0].message.includes('Scroll to read all'));
  assert.ok(h.log.asked[0].message.endsWith(`${'x'.repeat(3000)}\\u202e\\u0007`));
  assert.equal(h.log.asked[0].always, undefined);
  assert.equal((await h.call('sshRun', { host: 'web', command: 'ls' })).text, 'The user did not allow this.');
  assert.equal(h.log.ran.length, 1);
  assert.equal(visible('a\nb c'), 'a\nb c');
  for (const c of ['\u061c', '\u3164', '\u2800', '\u180e', '\u115f', '\u00a0', '\u200b', '\t']) assert.match(visible(`a${c}b`), /^a\\u[0-9a-f]{4}b$/);
  assert.equal(visible('\u{e0041}é漢'), '\\u{e0041}é漢');
});

test('an unknown host shows its fingerprint first; a changed one is refused without a question', async (t) => {
  const h = service(t, { answers: ['once', 'once'], known: 'No ED25519 host key is known for x' });
  assert.equal((await h.call('sshRun', { host: 'web', command: 'ls' })).error, false);
  assert.match(h.log.asked[1].message, /SHA256:abc/);
  assert.deepEqual(h.log.remembered, ['x ssh-ed25519 AAAA']);
  const c = service(t, { answers: ['once'], known: 'REMOTE HOST IDENTIFICATION HAS CHANGED' });
  assert.match((await c.call('sshRun', { host: 'web', command: 'ls' })).text, /another key/);
  assert.equal(c.log.asked.length, 1);
  assert.deepEqual(c.log.ran, []);
});

test('files are copied only from and into the project and the added folders', async (t) => {
  const h = service(t, { answers: ['once'] });
  const outside = fs.realpathSync(dir(t));
  fs.writeFileSync(path.join(outside, 'o.txt'), 'x');
  fs.writeFileSync(path.join(h.project, 'a.txt'), 'x');
  fs.mkdirSync(path.join(h.project, '.ssh'));
  fs.writeFileSync(path.join(h.project, '.ssh', 'id'), 'x');
  fs.mkdirSync(path.join(h.project, '.git'));
  const up = (local) => h.call('sshUpload', { host: 'web', local, remote: '/r' });
  const down = (local, more) => h.call('sshDownload', { host: 'web', local, remote: '/r', ...more });
  assert.match((await up(path.join(outside, 'o.txt'))).text, /outside the project/);
  assert.match((await up('../x')).text, /outside the project/);
  assert.match((await up('.ssh/id')).text, /SSH folder/);
  assert.match((await up('missing')).text, /does not exist/);
  assert.match((await up('.git')).text, /single files/);
  assert.match((await down('.git/hooks')).text, /\.git/);
  assert.match((await down('a.txt')).text, /exists/);
  assert.match((await down('no/dir/x')).text, /folder does not exist/);
  assert.deepEqual(h.log.asked, [], 'nothing of this asked the user');
  assert.equal((await up('a.txt')).error, false);
  assert.equal((await down('a.txt', { overwrite: true })).error, false);
  h.hosts.setFolder({ projectPath: h.project, folder: outside });
  assert.equal((await up(path.join(outside, 'o.txt'))).error, false);
  assert.deepEqual(h.log.ran.map((r) => r[0]), ['up', 'down', 'up']);
  fs.mkdirSync(path.join(h.project, '.git', 'hooks'));
  fs.symlinkSync(path.join(h.project, '.git'), path.join(h.project, 'link'), 'junction');
  assert.match((await down('link/hooks/pc')).text, /\.git/);
  assert.match((await down('.GIT/hooks/pc')).text, /\.git|folder does not exist/);
  if (process.platform === 'win32') for (const p of ['.git::$INDEX_ALLOCATION/hooks/pc', '.git./hooks/pc', 'a.txt::$DATA', 'a.txt.', 'a.txt. ./x']) assert.equal((await down(p)).error, true, p);
  fs.mkdirSync(path.join(h.project, 'app-data'));
  assert.match((await down('app-data/x')).text, /own files/);
  assert.equal(h.log.ran.length, 3);
  assert.match(h.hosts.setFolder({ projectPath: h.project, folder: path.parse(outside).root }).error, /whole drive/);
});

test('ssh\'s own words never reach the agent, a command\'s 255 does, and a refusal has the keys looked at again', async (t) => {
  const say = async (result, n = 1) => { const h = service(t, { answers: ['once'], result }); let r; for (let i = 0; i < n; i++) r = await h.call('sshRun', { host: 'web', command: 'x' }); return { ...r, checks: h.log.checks }; };
  const cut = await say({ code: 255, own: 'Connection closed by 192.0.2.7 port 22' });
  assert.deepEqual([cut.error, cut.text], [true, 'web: the connection failed.\n\nOutput so far:\nfine']);
  const nested = await say({ code: 255, err: 'connect to host other: Connection refused' });
  assert.equal(nested.error, false);
  assert.match(nested.text, /Exit code: 255[^]*Connection refused/);
  assert.equal((await say({ code: 0 }, 2)).checks, 1);
  assert.equal((await say({ code: 255, own: 'u@h: Permission denied (publickey).' }, 2)).checks, 2);
  const h = service(t, { answers: ['once'], result: { code: 255, err: 'Unable to negotiate with 192.0.2.7 port 22: no match\nscp: Connection closed' } });
  fs.writeFileSync(path.join(h.project, 'a.txt'), 'x');
  assert.equal((await h.call('sshUpload', { host: 'web', local: 'a.txt', remote: '/r' })).text, 'web: the file was not copied. Connection closed');
});

test('a jump host that changes takes the grants of the hosts behind it back, and a moved project keeps its hosts', () => {
  const s = store();
  const a = s.hosts.save(own({ name: 'a' })).id;
  const b = s.hosts.save(own({ name: 'b', jump: a, projects: [P1] })).id;
  s.hosts.setAllowed({ projectPath: P1, id: b });
  s.hosts.setAllowed({ id: b });
  assert.match(s.hosts.save({ id: a, name: 'a', kind: 'config', alias: 'x', projects: 'all' }).error, /"b" uses it/);
  assert.ok(s.hosts.save({ ...s.hosts.byId(a), address: 'new.example.org' }).ok);
  assert.equal(s.hosts.isAllowed(s.hosts.byId(b), P1), false);
  s.hosts.projectMoved(P1, P2);
  assert.deepEqual(s.hosts.byId(b).projects, [P2]);
});

test('a long call answers with an id and is asked for again; the session\'s end ends it', async (t) => {
  const h = service(t, { answers: ['once'], result: { never: true }, answerMs: 30 });
  const r = await h.call('sshRun', { host: 'web', command: 'sleep' });
  const id = /id (s-[0-9a-f]+)/.exec(r.text)[1];
  assert.match(r.text, /Still running on web/);
  assert.match((await h.call('sshResult', { id, waitSeconds: 1 })).text, /so far/i);
  assert.match((await h.call('sshResult', { id: 's-00000000' })).text, /no such SSH call/);
  for (let i = 0; i < 2; i++) await h.call('sshRun', { host: 'web', command: 'sleep' });
  assert.match((await h.call('sshRun', { host: 'web', command: 'sleep' })).text, /At most 3/);
  h.ssh.release();
  assert.deepEqual(h.ended, ['session', 'session', 'session']);
  assert.match((await h.call('sshRun', { host: 'web', command: 'ls' })).text, /session has ended/);
});

test('the flow names the host and the command or file', () => {
  for (const name of SSH_TOOL_NAMES) assert.match(appToolStep(`mcp__switchboard__${name}`, {}).label, /^SSH: (?!use)\S/, name);
  assert.equal(appToolStep('mcp__switchboard__sshRun', { host: 'web', command: 'ls -la' }).label, 'SSH: on web: ls -la');
  assert.equal(appToolStep('mcp__switchboard__sshUpload', { host: 'web', local: 'a', remote: '/b' }).label, 'SSH: on web: upload a to /b');
});
