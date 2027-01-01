// A project's forge issues (#816): the remote, the provider, the two CLIs' rows and every way there is no list.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const forgeIssues = require('../src/app/forge-issues');
const { parseRemoteUrl, providerForHost, normalizeRows, normalizeQuery, resolveBinary, classifyFailure, FORGES } = forgeIssues;

test('a remote URL gives host and path, in every shape git writes', () => {
  const want = { host: 'github.com', path: 'owner/repo' };
  for (const url of [
    'https://github.com/owner/repo.git',
    'https://github.com/owner/repo',
    'https://www.github.com/owner/repo.git',
    'git\u0040github.com:owner/repo.git',
    'ssh://git\u0040github.com/owner/repo.git',
    'ssh://git\u0040ssh.github.com:443/owner/repo.git',
  ]) assert.deepEqual(parseRemoteUrl(url), want, url);
  assert.deepEqual(parseRemoteUrl('git\u0040gitlab.example.org:group/sub/repo.git'), { host: 'gitlab.example.org', path: 'group/sub/repo' });
  assert.deepEqual(parseRemoteUrl('https://gitlab.example.org:8443/group/repo'), { host: 'gitlab.example.org:8443', path: 'group/repo' });
});

test('credentials in a remote URL go nowhere', () => {
  const parsed = parseRemoteUrl('https://user:secret-token\u0040github.com/owner/repo.git');
  assert.deepEqual(parsed, { host: 'github.com', path: 'owner/repo' });
  assert.ok(!JSON.stringify(parsed).includes('secret'));
});

test('a service\'s SSH-over-443 name becomes its real host, and plain http stays plain', () => {
  assert.deepEqual(parseRemoteUrl('ssh://git\u0040altssh.gitlab.com:443/o/r.git'), { host: 'gitlab.com', path: 'o/r' });
  assert.deepEqual(parseRemoteUrl('git+ssh://git\u0040github.com/o/r.git'), { host: 'github.com', path: 'o/r' });
  const http = parseRemoteUrl('http://git.example.org/o/r');
  assert.equal(FORGES.gitlab.repoArg(http), 'http://git.example.org/o/r');
});

test('a local path, or a segment that could read as a flag, is no hosted repository', () => {
  for (const url of ['', 'C' + ':/repos/project.git', 'https://github.com/o/%zz', '../other', '/srv/git/project.git', 'file:///srv/project.git',
    'https://github.com/only-owner', 'https://github.com/-R/repo', 'git\u0040github.com:owner/-x', 'https://github.com/owner/..']) {
    assert.equal(parseRemoteUrl(url), null, url);
  }
});

test('auto decides from the host, and a name that says neither decides nothing', () => {
  assert.equal(providerForHost('github.com'), 'github');
  assert.equal(providerForHost('gitlab.com'), 'gitlab');
  assert.equal(providerForHost('gitlab.example.org:8443'), 'gitlab');
  assert.equal(providerForHost('git.example.org'), null);
  assert.equal(providerForHost('notgitlab.example.org'), null);
});

test('gh names a host only where it is not github.com, and takes OWNER/REPO alone', () => {
  const { repoArg } = FORGES.github;
  assert.equal(repoArg({ host: 'github.com', path: 'o/r' }), 'o/r');
  assert.equal(repoArg({ host: 'ghe.example.org', path: 'o/r' }), 'ghe.example.org/o/r');
  assert.equal(repoArg({ host: 'github.com', path: 'a/b/c' }), null);
  assert.equal(FORGES.gitlab.repoArg({ host: 'gitlab.com', path: 'a/b/c' }), 'https://gitlab.com/a/b/c');
});

const REPO = { host: 'example.org', path: 'o/r' };
test('both CLIs read open issues by default and carry no write verb', () => {
  for (const forge of Object.values(FORGES)) {
    for (const state of ['open', 'closed', 'all']) {
      for (const query of [{ state, assignee: true, author: true }, { state }, { state, search: 'x' }]) {
        const args = forge.listArgs(REPO, normalizeQuery(query), 'me');
        assert.equal(args[0], 'api');
        // A GET, or a GraphQL query: the one thing that reaches GitHub as a POST, and it can only read.
        assert.ok(!args.some((a) => /^(-X|--method|-F|--field|--input)/.test(a)), args.join(' '));
        if (args.includes('-f')) assert.ok(args[1] === 'graphql' && args.find((a) => a.startsWith('query=')).startsWith('query=query('), args.join(' '));
        assert.ok(!/\bmutation\b|\bcreate\b|\bclose\b|\bedit\b|\bdelete\b|\bcomment\b/.test(args.join(' ')), args.join(' '));
      }
    }
    // The single read (#874) is a view or a GET and nothing else.
    for (const args of forge.viewArgs('o/r', 7, { host: 'gitlab.com', path: 'o/r' })) {
      assert.ok(args[0] === 'issue' ? args[1] === 'view' : args[0] === 'api' && !args.includes('-X') && !args.includes('--method'), args.join(' '));
      assert.ok(!/\bcreate\b|\bclose\b|\bedit\b|\bdelete\b|\bcomment\b/.test(args.join(' ')), args.join(' '));
    }
  }
  assert.match(FORGES.github.listArgs(REPO).join(' '), /states:\[OPEN\]/);
  assert.match(FORGES.gitlab.listArgs(REPO).at(-1), /state=opened/);
});

// #830: the state and the two toggles are CLI arguments, one each.
test('each provider spells the state and the two toggles its own way', () => {
  const gh = (q) => FORGES.github.listArgs(REPO, normalizeQuery(q)).join(' ');
  assert.match(gh({ state: 'closed' }), /states:\[CLOSED\]/);
  assert.match(gh({ state: 'all' }), /states:\[OPEN,CLOSED\]/);
  // `filterBy` answers nothing for `@me` and says no error, so the toggles go through the search.
  assert.match(gh({ assignee: true }), /q=repo:o\/r is:issue state:open assignee:@me sort:created-desc$/);
  assert.match(gh({ author: true, state: 'all' }), /q=repo:o\/r is:issue author:@me sort:created-desc$/);
  assert.doesNotMatch(gh({}), /@me|search\(/);
  const gl = (q, me) => new URL('x:/' + FORGES.gitlab.listArgs(REPO, normalizeQuery(q), me).at(-1)).searchParams;
  assert.equal(gl({ state: 'closed' }).get('state'), 'closed');
  assert.equal(gl({ state: 'all' }).has('state'), false);
  assert.equal(gl({ assignee: true }).get('scope'), 'assigned_to_me');
  assert.equal(gl({ author: true }, 'someone').get('author_username'), 'someone');
  assert.equal(gl({ author: true }, '').has('author_username'), false, 'no name, no author filter');
  assert.equal(gl({ author: true }, '-x').has('author_username'), false, 'a name that reads as a flag is no name');
});

// #1004: the label and the order go to the forge, or they would only hold for the page that was read.
test('the label, the order and the page reach the forge as values', () => {
  const gh = (q, after) => FORGES.github.listArgs(REPO, normalizeQuery(q), '', after);
  assert.ok(gh({ label: 'a b' }).includes('label[]=a b'));
  assert.match(gh({ sort: 'oldest' }).join(' '), /orderBy:\{field:CREATED_AT,direction:ASC\}/);
  assert.match(gh({ sort: 'updated' }).join(' '), /orderBy:\{field:UPDATED_AT,direction:DESC\}/);
  assert.match(gh({ author: true, label: 'say "hi"', sort: 'updated_oldest' }).join(' '), /label:"say \\"hi\\"" sort:updated-asc$/);
  assert.ok(gh({}, 'abc=').includes('after=abc='));
  assert.ok(!gh({}).some((a) => a.startsWith('after=')));
  assert.match(gh({}).join(' '), /labels\(first:100,orderBy/, 'the first page brings the project\'s labels');
  assert.doesNotMatch(gh({}, 'abc=').join(' '), /labels\(first:100,orderBy/, 'a later one does not');
  const gl = (q, after) => new URL('x:/' + FORGES.gitlab.listArgs({ host: 'h', path: 'g/s/r' }, normalizeQuery(q), '', after).at(-1));
  assert.equal(gl({}).pathname, '/projects/g%2Fs%2Fr/issues');
  assert.equal(gl({ label: 'a&b' }).searchParams.get('labels'), 'a&b');
  assert.deepEqual(['order_by', 'sort', 'page', 'per_page'].map((k) => gl({ sort: 'updated_oldest' }, 3).searchParams.get(k)), ['updated_at', 'asc', '3', '100']);
  assert.equal(normalizeQuery({ label: 'a\nb' }).label, '', 'no control character');
  assert.equal(normalizeQuery({ label: 'x'.repeat(5000) }).label, '');
  assert.equal(normalizeQuery({ sort: 'toString' }).sort, 'newest');
  for (const bad of ['--x y', 'a\nb', '', 7, {}]) assert.equal(FORGES.github.isAfter(bad), false, String(bad));
  for (const bad of ['2', 1, 1.5, -3]) assert.equal(FORGES.gitlab.isAfter(bad), false, String(bad));
});

test('a page says the total and where the next one starts, in either shape', () => {
  const gh = FORGES.github.fromList(ghList([{ number: 1 }], { total: 943, next: 'c1', labels: ['bug'] }));
  assert.deepEqual([gh.rows.length, gh.total, gh.next, gh.labels], [1, 943, 'c1', ['bug']]);
  const found = FORGES.github.fromList(ghList([{ number: 1 }], { total: 1500, next: null, search: true }));
  assert.deepEqual([found.total, found.next, found.counted, found.reach], [1500, null, true, 1000]);
  const gl = FORGES.gitlab.fromList(glList([{ iid: 1 }], { total: 1925, next: 2 }).replace(/\n/g, '\r\n'));
  assert.deepEqual([gl.rows.length, gl.total, gl.next], [1, 1925, 2]);
  const end = FORGES.gitlab.fromList(glList([], {}));
  assert.deepEqual([end.total, end.next], [null, null], 'an empty or missing header is no number');
  assert.throws(() => FORGES.gitlab.fromList('[]'));
  assert.equal(FORGES.gitlab.totalFrom('{"statistics":{"counts":{"all":9,"closed":7,"opened":2}}}', { state: 'open' }), 2);
  assert.equal(FORGES.gitlab.totalFrom('nonsense', { state: 'open' }), null);
});

test('a query the window sends is cut down to what the CLI may get', () => {
  assert.deepEqual(normalizeQuery(), OPEN);
  assert.deepEqual(normalizeQuery({ state: '--evil', assignee: 'yes', author: 1 }), OPEN);
  assert.deepEqual(normalizeQuery({ state: 'all', assignee: true, author: true }), { ...OPEN, state: 'all', assignee: true, author: true });
});

test('a row of either CLI becomes the same issue', () => {
  const when = '2026-11-06T10:22:19Z';
  const gh = normalizeRows(FORGES.github, [{ number: 7, title: 'T', labels: { nodes: [{ name: 'bug' }] }, author: { login: 'a' }, createdAt: when, updatedAt: when, url: 'https://x/7', body: 'B', state: 'OPEN' }]);
  const gl = normalizeRows(FORGES.gitlab, [{ iid: 7, title: 'T', labels: ['bug'], author: { username: 'a' }, created_at: when, updated_at: when, web_url: 'https://x/7', description: 'B', state: 'opened' }]);
  assert.deepEqual(gh, gl);
  assert.deepEqual(gh[0], { number: 7, title: 'T', labels: ['bug'], author: 'a', createdAt: Date.parse(when), updatedAt: Date.parse(when), url: 'https://x/7', body: 'B', state: 'open' });
  assert.equal(normalizeRows(FORGES.gitlab, [{ iid: 1, title: 'T', state: 'closed' }])[0].state, 'closed');
  assert.equal(normalizeRows(FORGES.github, [{ number: 1, title: 'T', state: 'merged?' }])[0].state, '', 'an unknown state is none');
});

test('an issue of another repository says whose it is, one of the project\'s own does not', () => {
  const row = (nameWithOwner) => ({ number: 12, title: 'T', repository: { nameWithOwner } });
  const rows = normalizeRows(FORGES.github, [row('O/R'), row('x/y'), { number: 1, title: 'T' }], 'o/r');
  assert.deepEqual(rows.map((r) => r.repo), [undefined, 'x/y', undefined]);
  assert.match(FORGES.github.listArgs(REPO, normalizeQuery({ search: 'x' })).join(' '), /repository\{nameWithOwner\}/);
});

test('a foreign row cannot carry a link that is not web, and a broken row is dropped', () => {
  const [row] = normalizeRows(FORGES.github, [{ number: 1, title: 'T', url: 'javascript:alert(1)', labels: 'x', body: null }]);
  assert.equal(row.url, '');
  assert.deepEqual(row.labels, []);
  assert.equal(row.body, '');
  assert.deepEqual(normalizeRows(FORGES.github, [{ title: 'no number' }, { number: 2 }, null]), []);
  assert.deepEqual(normalizeRows(FORGES.github, 'not a list'), []);
});

test('a shim is refused by name, an empty path means PATH', () => {
  assert.deepEqual(resolveBinary(FORGES.github, {}), { file: 'gh' });
  assert.deepEqual(resolveBinary(FORGES.gitlab, { forgeGlabPath: ' /opt/glab ' }), { file: '/opt/glab' });
  const refused = resolveBinary(FORGES.github, { forgeGhPath: '/opt/gh.CMD' });
  assert.equal(refused.reason, 'shim');
  assert.equal(refused.file, undefined);
  assert.equal(resolveBinary(FORGES.github, { forgeGhPath: 'tools/gh' }).reason, 'bad-path');
  assert.equal(resolveBinary(FORGES.github, { forgeGhPath: 'C:gh.exe' }).reason, 'bad-path');
});

test('each failure has its own reason, and a path in stderr is not repeated', () => {
  const f = FORGES.github;
  assert.equal(classifyFailure(f, { code: 'ENOENT' }, '').reason, 'missing');
  assert.equal(classifyFailure(f, { code: 1 }, 'To get started, please run: gh auth login').reason, 'login');
  assert.equal(classifyFailure(f, { code: 1 }, 'HTTP 401: Bad credentials').reason, 'login');
  assert.match(classifyFailure(f, { killed: true }, '').message, /did not answer/);
  assert.match(classifyFailure(f, { code: 1 }, 'the repository has disabled issues').message, /disabled issues/);
  assert.match(classifyFailure(f, { code: 1 }, 'ERROR\n\n404 Not Found').message, /404 Not Found/);
  for (const text of ['open C' + ':\\Users\\someone\\x: denied', 'open "/home/someone/x": denied', 'config=/home/someone/x', 'read ~/.config/someone', 'no //nas/someone/x',
    'config:/home/someone/x', 'file:///home/someone/x', '[/home/someone/x]', 'at \\Users\\someone\\x', 'at ..\\someone\\x']) {
    assert.ok(!classifyFailure(f, { code: 1 }, text).message.includes('someone'), text);
  }
  assert.match(classifyFailure(f, { code: 1 }, 'cannot reach https://gitlab.example.org/x').message, /gitlab\.example\.org/, 'a URL is not a local path');
  assert.ok(!classifyFailure(f, { code: 1 }, 'cannot reach https://user:token\u0040host.example/x').message.includes('token'));
  assert.ok(!classifyFailure(f, { code: 1 }, 'cannot reach https://user:pa\u0040ss\u0040host.example/x').message.includes('ss\u0040'));
  for (const text of ['GraphQL: Could not resolve to a Repository with the name \'o/r\'', 'HTTP 404: Not Found (https://api.github.com/repos/o/r/issues)', 'dial tcp: lookup host.example: no such host']) {
    assert.ok(classifyFailure(f, { code: 1 }, text).message.includes(text.slice(0, 12)), text);
  }
  assert.equal(classifyFailure(f, { code: 1 }, 'catalog invalid').reason, 'failed');
});

test('the filter reads number, title, author, labels and description', () => {
  const { filterIssues } = require('../src/renderer/views/tasks-logic');
  const rows = [
    { number: 7, title: 'Crash', author: 'a', labels: ['bug'], body: 'on start' },
    { number: 8, title: 'Idea', author: 'b', labels: [], body: '' },
  ];
  assert.equal(filterIssues(rows, '').length, 2);
  for (const q of ['#7', 'CRASH', 'bug', 'on start']) assert.deepEqual(filterIssues(rows, q).map((r) => r.number), [7], q);
  assert.deepEqual(filterIssues(rows, 'nothing'), []);
});

// What the CLIs print for a page.
const OPEN = { state: 'open', assignee: false, author: false, label: '', sort: 'newest' };
function ghList(nodes, { total = nodes.length, next = null, labels = [], search = false } = {}) {
  const pageInfo = { hasNextPage: next != null, endCursor: next };
  const repository = { hasIssuesEnabled: true, labels: { nodes: labels.map((name) => ({ name })) } };
  return JSON.stringify({ data: search ? { repository, search: { issueCount: total, pageInfo, nodes } } : { repository: { ...repository, issues: { totalCount: total, pageInfo, nodes } } } });
}
const glList = (rows, { total = '', next = '' } = {}) => `HTTP/2.0 200 OK\nX-Next-Page: ${next}\nX-Total: ${total}\n\n${JSON.stringify(rows)}`;

// The whole path through fakes: execFile records what would start, so nothing here runs a CLI.
// An `api` call that is no list (the user name, the labels) is answered by `<cli> api`.
function fake({ settings = {}, global = {}, remote = 'https://github.com/o/r.git', answers = {} } = {}) {
  const calls = [];
  forgeIssues.init({
    effectiveSettings: () => ({ forgeIssuesEnabled: true, forgeProvider: 'auto', forgeRemote: 'origin', ...settings }),
    getSetting: () => global,
    execFile: (file, args, options, cb) => {
      calls.push({ file, args, options });
      if (file === 'git') { setImmediate(() => cb(remote ? null : new Error('no'), `${remote}\n`, '')); return {}; }
      const list = args[1] === 'graphql' || /\/issues\?/.test(args.at(-1));
      const empty = args[1] === 'graphql' ? ghList([], { search: /search\(/.test(args.join(' ')) }) : list ? glList([], { total: 0 }) : '[]';
      const a = (list ? answers[file] : answers[`${file} api`] || (args[0] !== 'api' && answers[file])) || { stdout: empty };
      setImmediate(() => cb(a.err || null, a.stdout || '', a.stderr || ''));
      return {};
    },
  });
  return calls;
}

test('off by default answers without starting anything', async () => {
  const calls = fake({ settings: { forgeIssuesEnabled: false } });
  assert.deepEqual(await forgeIssues.listIssues('<project>'), { enabled: false });
  assert.deepEqual(calls, []);
});

// A bare `gh` is looked up in the child's cwd before PATH on Windows, so a cwd would run a repository's own gh.exe.
test('no process gets the project as its working directory', async () => {
  const calls = fake();
  await forgeIssues.listIssues('<project>');
  assert.equal(calls.length, 2);
  for (const c of calls) assert.equal(c.options.cwd, undefined, c.file);
});

test('a project or a binary on someone else\'s share starts nothing', async () => {
  const calls = fake();
  forgeIssues.init({
    effectiveSettings: () => ({ forgeIssuesEnabled: true }),
    getSetting: () => ({ forgeGhPath: '//host/share/gh.exe' }),
    isForeignNetworkFile: (p) => /host/.test(p),
    execFile: (file, args, options, cb) => { calls.push({ file }); setImmediate(() => cb(null, 'https://github.com/o/r\n', '')); return {}; },
  });
  assert.equal((await forgeIssues.listIssues('//host/share/p')).reason, 'no-remote');
  assert.deepEqual(calls, []);
  assert.equal((await forgeIssues.listIssues('<project>')).reason, 'bad-path');
  assert.deepEqual(calls.map((c) => c.file), ['git']);
  assert.equal((await forgeIssues.checkCli('github')).ok, false);
});

test('a settings import cannot choose the binary', () => {
  const { validateImportPayload, buildExportPayload } = require('../src/app/settings-transfer');
  const payload = buildExportPayload({ forgeGhPath: '/opt/gh', forgeGlabPath: '/opt/glab', forgeIssuesEnabled: true }, 'now', []);
  assert.equal(payload.global.forgeGhPath, '/opt/gh', 'an export still carries them');
  const check = validateImportPayload(payload);
  assert.equal(check.ok, true);
  assert.equal(check.global.forgeGhPath, undefined);
  assert.equal(check.global.forgeGlabPath, undefined);
  assert.equal(check.global.forgeIssuesEnabled, true);
});

// The guard is optional on ctx, so a wiring that forgets it would fail open with nothing to notice.
test('main hands the module its network guard', () => {
  const main = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.match(main, /forgeIssues\.init\(\{[^}]*isForeignNetworkFile/);
});

test('a GitHub remote is read through gh, without a shell, for the chosen remote', async () => {
  const calls = fake({ settings: { forgeRemote: 'upstream' }, answers: { gh: { stdout: ghList([{ number: 1, title: 'T' }]) } } });
  const res = await forgeIssues.listIssues('<project>');
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'GitHub');
  assert.equal(res.issues[0].number, 1);
  assert.deepEqual(calls[0].args, ['-C', '<project>', 'remote', 'get-url', 'upstream']);
  assert.equal(calls[1].file, 'gh');
  assert.ok(calls.every((c) => !c.options.shell));
});

test('the provider setting beats the host, and the saved binary path is what starts', async () => {
  const calls = fake({ settings: { forgeProvider: 'gitlab' }, remote: 'https://git.example.org/o/r.git', global: { forgeGlabPath: '/opt/glab' } });
  const res = await forgeIssues.listIssues('<project>');
  assert.equal(res.provider, 'GitLab');
  assert.ok(calls.slice(1).every((c) => c.file === '/opt/glab'));
});

test('no remote, an unknown host, a bad remote name and bad output each say so', async () => {
  fake({ remote: '' });
  assert.equal((await forgeIssues.listIssues('<project>')).reason, 'no-remote');
  fake({ remote: 'https://git.example.org/o/r.git' });
  assert.equal((await forgeIssues.listIssues('<project>')).reason, 'no-provider');
  const calls = fake({ settings: { forgeRemote: '--upload-pack=x' } });
  assert.equal((await forgeIssues.listIssues('<project>')).reason, 'no-remote');
  assert.deepEqual(calls, [], 'a remote name that reads as a flag reaches no process');
  fake({ answers: { gh: { stdout: 'not json' } } });
  assert.equal((await forgeIssues.listIssues('<project>')).reason, 'failed');
});

// #830: one CLI start per project and query, shared by every caller.
test('the same project and query read once, another query or a reload read again', async () => {
  const calls = fake({ answers: { gh: { stdout: ghList([{ number: 1, title: 'T', state: 'OPEN' }]) } } });
  const lists = () => calls.filter((c) => c.file === 'gh').length;
  const [a, b] = await Promise.all([forgeIssues.listIssues('<project>'), forgeIssues.listIssues('<project>', { state: 'open' })]);
  assert.equal(a, b, 'two callers share one answer');
  assert.equal(lists(), 1);
  await forgeIssues.listIssues('<project>', { state: 'closed' });
  assert.equal(lists(), 2);
  await forgeIssues.listIssues('<project>', {}, { force: true });
  assert.equal(lists(), 3);
  const res = await forgeIssues.listIssues('<project>', { assignee: true });
  assert.deepEqual(res.query, { ...OPEN, assignee: true });
  assert.deepEqual(res.supports, { state: true, assignee: true, author: true });
  assert.equal(res.issues[0].state, 'open');
});

test('a failed answer is not held, so the next open asks again', async () => {
  const calls = fake({ answers: { gh: { err: { code: 1 }, stderr: 'HTTP 401: Bad credentials' } } });
  assert.equal((await forgeIssues.listIssues('<project>')).reason, 'login');
  await forgeIssues.listIssues('<project>');
  assert.equal(calls.filter((c) => c.file === 'gh').length, 2);
});

test('GitLab asks for the user name once and filters by it', async () => {
  const calls = fake({
    settings: { forgeProvider: 'gitlab' }, remote: 'https://gitlab.example.org/g/r.git',
    answers: { 'glab api': { stdout: JSON.stringify({ username: 'someone' }) } },
  });
  const res = await forgeIssues.listIssues('<project>', { author: true });
  assert.equal(res.supports.author, true);
  assert.deepEqual(calls[1].args, ['api', 'user', '--hostname', 'gitlab.example.org']);
  const isList = (c) => /\/issues\?/.test(c.args.at(-1));
  assert.match(calls.find(isList).args.at(-1), /author_username=someone/);
  await forgeIssues.listIssues('<project>', { author: true, state: 'all' });
  assert.equal(calls.filter((c) => c.args[1] === 'user').length, 1, 'the name is read once');
});

test('a reload asks GitLab for the name again, so a login made meanwhile counts', async () => {
  const calls = fake({
    settings: { forgeProvider: 'gitlab' }, remote: 'https://gitlab.example.org/g/r.git',
    answers: { 'glab api': { err: { code: 1 }, stderr: 'not logged in' } },
  });
  assert.equal((await forgeIssues.listIssues('<project>')).supports.author, false);
  await forgeIssues.listIssues('<project>', { state: 'all' });
  assert.equal(calls.filter((c) => c.args[1] === 'user').length, 1, 'a failure is believed for a while');
  await forgeIssues.listIssues('<project>', {}, { force: true });
  assert.equal(calls.filter((c) => c.args[1] === 'user').length, 2);
});

test('a changed binary path or remote is a different answer, and failing callers share one start', async () => {
  let global = {};
  const calls = [];
  forgeIssues.init({
    effectiveSettings: () => ({ forgeIssuesEnabled: true }),
    getSetting: () => global,
    execFile: (file, args, options, cb) => {
      calls.push({ file, args });
      if (file === 'git') setImmediate(() => cb(null, 'https://github.com/o/r\n', ''));
      else setImmediate(() => cb(file === 'gh' ? { code: 1 } : null, ghList([]), file === 'gh' ? 'HTTP 401' : ''));
      return {};
    },
  });
  const [a, b] = await Promise.all([forgeIssues.listIssues('<project>'), forgeIssues.listIssues('<project>')]);
  assert.equal(a, b);
  assert.equal(calls.filter((c) => c.file === 'gh').length, 1, 'one start while it is in flight');
  global = { forgeGhPath: '/opt/gh' };
  assert.equal((await forgeIssues.listIssues('<project>')).ok, true);
  assert.equal(calls.filter((c) => c.file === '/opt/gh').length, 1);
});

test('GitLab without a readable name leaves "opened by me" out', async () => {
  const calls = fake({
    settings: { forgeProvider: 'gitlab' }, remote: 'https://gitlab.example.org/g/r.git',
    answers: { 'glab api': { err: { code: 1 }, stderr: '404' } },
  });
  const res = await forgeIssues.listIssues('<project>', { author: true });
  assert.equal(res.ok, true);
  assert.equal(res.supports.author, false);
  assert.equal(res.query.author, false);
  assert.ok(!calls.some((c) => c.args.some((a) => a.startsWith('--author'))));
});

test('the test control runs the saved binary and takes no path', async () => {
  const calls = fake({ global: { forgeGhPath: '/opt/gh' }, answers: { '/opt/gh': { stdout: 'gh version 2\nmore' } } });
  assert.deepEqual(await forgeIssues.checkCli('github'), { ok: true, message: 'gh version 2' });
  assert.deepEqual(calls[0].args, ['--version']);
  assert.equal((await forgeIssues.checkCli('__proto__')).ok, false);
  fake({ answers: { gh: { err: { code: 'ENOENT' } } } });
  assert.match((await forgeIssues.checkCli('github')).message, /not found/);
});

// #874: the forge's web pages, and one issue with its comments, in the same neutral shape for either CLI.
test('the web pages of a remote: the issue list and a new issue', () => {
  assert.deepEqual(FORGES.github.web({ host: 'github.com', path: 'o/r' }), { issues: 'https://github.com/o/r/issues', newIssue: 'https://github.com/o/r/issues/new' });
  assert.deepEqual(FORGES.gitlab.web({ host: 'gitlab.example', path: 'g/s/r', http: true }), { issues: 'http://gitlab.example/g/s/r/-/issues', newIssue: 'http://gitlab.example/g/s/r/-/issues/new' });
});

test('one issue reads the same from either CLI, comments in order, system notes left out', () => {
  const when = '2026-11-13T09:00:00Z';
  const gh = FORGES.github.fromView([{ number: 9, title: 'T', state: 'OPEN', labels: [{ name: 'bug' }], author: { login: 'a' }, url: 'https://x/9', body: 'B', createdAt: when,
    comments: [{ author: { login: 'b' }, body: 'first', createdAt: when }] }]);
  const gl = FORGES.gitlab.fromView([{ iid: 9, title: 'T', state: 'opened', labels: ['bug'], author: { username: 'a' }, web_url: 'https://x/9', description: 'B', created_at: when },
    [{ author: { username: 'b' }, body: 'first', created_at: when }, { system: true, body: 'changed the label', author: { username: 'bot' } }]]);
  assert.deepEqual(normalizeRows({ fromRow: (r) => r }, [gh]), normalizeRows({ fromRow: (r) => r }, [gl]));
  assert.deepEqual(gh.comments, [{ author: 'b', body: 'first', createdAt: when }]);
  assert.deepEqual(gl.comments, gh.comments);
  const [args] = FORGES.gitlab.viewArgs('https://gitlab.com/g/s/r', 9, { host: 'gitlab.com', path: 'g/s/r' });
  assert.deepEqual(args, ['api', '--hostname', 'gitlab.com', 'projects/g%2Fs%2Fr/issues/9'], 'the project path is one encoded segment');
});

// #874: one issue read through fakes — the number is checked first, and a refusal says why.
test('reading one issue: number checked, gh view with comments, refusals and the comment cap', async () => {
  for (const bad of ['-1', 'abc', 0, 1e21, '7; rm']) {
    const calls = fake();
    const r = await forgeIssues.readIssue('<project>', bad);
    assert.equal(r.ok, false, String(bad));
    assert.deepEqual(calls, [], 'nothing starts for a bad number');
  }
  const off = fake({ settings: { forgeIssuesEnabled: false } });
  assert.deepEqual(await forgeIssues.readIssue('<project>', 7), { enabled: false });
  assert.deepEqual(off, []);

  const comments = Array.from({ length: 130 }, (_, i) => ({ author: { login: 'u' }, body: 'c' + i, createdAt: '2026-11-13T09:00:00Z' }));
  const issue = { number: 7, title: 'T', state: 'OPEN', labels: [], author: { login: 'a' }, url: 'https://github.com/o/r/issues/7', body: 'B', createdAt: '2026-11-13T09:00:00Z', comments };
  const calls = fake({ answers: { gh: { stdout: JSON.stringify(issue) } } });
  const r = await forgeIssues.readIssue('<project>', '7');
  assert.equal(r.ok, true);
  assert.deepEqual(calls.find((c) => c.file === 'gh').args, ['issue', 'view', '7', '-R', 'o/r', '--json', 'number,title,state,labels,author,url,body,createdAt,comments']);
  assert.equal(r.issue.comments.length, 100, 'capped');
  assert.equal(r.issue.title, 'T');

  fake({ answers: { gh: { err: Object.assign(new Error('x'), { code: 1 }), stderr: 'To get started with GitHub CLI, please run:  gh auth login' } } });
  const login = await forgeIssues.readIssue('<project>', 7);
  assert.equal(login.reason, 'login');
  fake({ answers: { gh: { stdout: 'not json' } } });
  assert.equal((await forgeIssues.readIssue('<project>', 7)).ok, false);
});

test('a refused list after the remote was read still names the forge pages', async () => {
  fake({ answers: { gh: { err: Object.assign(new Error('x'), { code: 1 }), stderr: 'gh auth login' } } });
  const r = await forgeIssues.listIssues('<project>', null, { force: true });
  assert.equal(r.ok, false);
  assert.deepEqual(r.web, { issues: 'https://github.com/o/r/issues', newIssue: 'https://github.com/o/r/issues/new' });
});

// #897: the free text searched by the forge itself when the list read reached its cap.
test('a search is one value for either CLI, never a flag, cleaned and capped', () => {
  const q = normalizeQuery({ search: '  crash\n on\tstart  ' });
  assert.equal(q.search, 'crash  on start', 'a control character becomes a space, the ends are trimmed');
  assert.ok(!/[\u0000-\u001f]/.test(q.search), 'no control characters reach an argument');
  const gh = FORGES.github.listArgs(REPO, q);
  assert.ok(gh.includes(`q=repo:o/r is:issue state:open sort:created-desc ${q.search}`), 'after the fixed words, which an unclosed quote then cannot swallow');
  assert.deepEqual(FORGES.github.listArgs(REPO, normalizeQuery({ search: '--repo=x' })).filter((a) => a.startsWith('--repo')), [], 'a text that reads as a flag stays inside its value');
  const gl = new URL('x:/' + FORGES.gitlab.listArgs(REPO, q, '').at(-1)).searchParams;
  assert.equal(gl.get('search'), q.search);
  assert.equal(gl.get('in'), 'title,description');
  assert.equal(normalizeQuery({ search: 'x'.repeat(500) }).search.length, 200);
  assert.deepEqual(normalizeQuery({ search: '   ' }), OPEN, 'an empty search is no search');
  assert.deepEqual(normalizeQuery({ search: 42 }), OPEN);
});

test('a search is its own answer in the cache, beside the list it searches', async () => {
  const calls = fake({ answers: { gh: { stdout: ghList([{ number: 1, title: 'T', state: 'OPEN' }], { search: true }) } } });
  const lists = () => calls.filter((c) => c.file === 'gh');
  await forgeIssues.listIssues('<project>', { state: 'all' }, { force: true });
  await forgeIssues.listIssues('<project>', { state: 'all', search: 'crash' });
  await forgeIssues.listIssues('<project>', { state: 'all', search: 'crash' });
  await forgeIssues.listIssues('<project>', { state: 'all', search: 'other' });
  assert.equal(lists().length, 3, 'the list, then each text once');
  assert.ok(lists()[1].args.includes('q=repo:o/r is:issue sort:created-desc crash'), 'with the state the list asked for: all, so none is named');
});

// #1004: the pages after the first.
test('a later page is read on its own, shared while in flight, and is not the list main keeps', async () => {
  const calls = fake({ answers: { gh: { stdout: ghList([{ number: 1, title: 'T' }], { total: 943, next: 'c1', labels: ['bug'] }) } } });
  const starts = () => calls.filter((c) => c.file === 'gh').length;
  const first = await forgeIssues.listIssues('<project>', {});
  assert.deepEqual([first.total, first.next, first.labels], [943, 'c1', ['bug']]);
  const [a, b] = await Promise.all([1, 2].map(() => forgeIssues.listIssues('<project>', {}, { after: 'c1' })));
  assert.equal(a, b);
  assert.equal(starts(), 2);
  assert.ok(calls.at(-1).args.includes('after=c1'));
  assert.deepEqual([a.source, a.labels], [first.source, undefined]);
  assert.equal(await forgeIssues.listIssues('<project>', {}), first, 'the first page is still the answer held');
  await forgeIssues.listIssues('<project>', {}, { after: 'c1' });
  assert.equal(starts(), 3, 'a page is not held once it was handed over');
  await forgeIssues.listIssues('<project>', {}, { after: 'first' });
  assert.ok(!calls.at(-1).args.some((a) => a.startsWith('after=')), 'the first page as one among others');
  const before = starts();
  assert.equal((await forgeIssues.listIssues('<project>', {}, { after: '--x y' })).ok, false);
  assert.equal(starts(), before, 'a start that is none of the forge\'s reaches no process');
});

test('GitLab: the total from the headers, or from the statistics when they leave it out, and the project\'s labels', async () => {
  const gitlab = { settings: { forgeProvider: 'gitlab' }, remote: 'https://gitlab.example.org/g/r.git' };
  let calls = fake({ ...gitlab, answers: { glab: { stdout: glList([{ iid: 1, title: 'T' }], { total: 1925, next: 2 }) }, 'glab api': { stdout: '[{"name":"bug"}]' } } });
  const res = await forgeIssues.listIssues('<project>', {});
  assert.deepEqual([res.total, res.next, res.labels], [1925, 2, ['bug']]);
  assert.ok(!calls.some((c) => /statistics/.test(c.args.at(-1))));
  calls = fake({ ...gitlab, answers: { glab: { stdout: glList([{ iid: 1, title: 'T' }], { next: 2 }) }, 'glab api': { stdout: '{"statistics":{"counts":{"all":12001,"closed":12000,"opened":1}}}' } } });
  assert.equal((await forgeIssues.listIssues('<project>', { state: 'closed', label: 'bug' })).total, 12000);
  assert.match(calls.at(-1).args.at(-1), /issues_statistics\?labels=bug&scope=all$/);
  assert.equal((await forgeIssues.listIssues('<project>', { state: 'closed' }, { after: 2 })).total, null, 'a later page does not ask again');
});

// GitHub's list follows a rename, its search does not and says no error.
test('a renamed repository is searched by the name it has today, asked for once', async () => {
  const calls = [];
  const page = (name, nodes) => JSON.stringify({ data: { repository: { nameWithOwner: name }, search: { issueCount: nodes.length, pageInfo: {}, nodes } } });
  forgeIssues.init({
    effectiveSettings: () => ({ forgeIssuesEnabled: true }),
    getSetting: () => ({}),
    execFile: (file, args, options, cb) => {
      if (file === 'git') { setImmediate(() => cb(null, 'https://github.com/old/name.git\n', '')); return {}; }
      const q = args.find((a) => a.startsWith('q='));
      calls.push(q);
      const found = q.includes('repo:new/name ') ? [{ number: 7, title: 'T', repository: { nameWithOwner: 'new/name' } }] : [];
      setImmediate(() => cb(null, page('new/name', found), ''));
      return {};
    },
  });
  const res = await forgeIssues.listIssues('<project>', { author: true });
  assert.deepEqual([res.total, res.issues.map((i) => [i.number, i.repo])], [1, [[7, undefined]]], 'its own issue, not another repository\'s');
  assert.equal(calls.length, 2);
  await forgeIssues.listIssues('<project>', { assignee: true });
  assert.equal(calls.length, 3, 'the name is known now');
  assert.match(calls[2], /^q=repo:new\/name /);
});

test('a repository with its issues turned off says so', async () => {
  fake({ answers: { gh: { stdout: JSON.stringify({ data: { repository: { hasIssuesEnabled: false, issues: { totalCount: 0, pageInfo: {}, nodes: [] } } } }) } } });
  const res = await forgeIssues.listIssues('<project>');
  assert.equal(res.ok, false);
  assert.match(res.message, /turned off/);
  for (const q of [{}, { author: true }, { search: 'x' }]) assert.match(FORGES.github.listArgs(REPO, normalizeQuery(q)).join(' '), /hasIssuesEnabled/, 'asked for in the search too');
});
