// The MCP server list in main (#790 T3, #977 T2, spec 38). A fake fetch throughout: no request leaves the machine.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  searchRegistry: ask, searchKept, requestUrl, registerIpc, init, SOURCES, FAILED, BUSY, LONG_TERM, MAX_TERM, MAX_RESULTS, KEEP_MS,
} = require('../src/app/mcp-registry');
// Most tests are about one search without a page mark.
const searchRegistry = (term, opts) => ask(term, undefined, opts);

// A server row in the shape spec 38 "Registry facts" recorded.
const row = (server) => ({ server, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } } });
const pypi = (identifier) => ({ registryType: 'pypi', identifier, transport: { type: 'stdio' } });
const SAMPLE = {
  servers: [row({
    name: 'io.github.example/demo-mcp',
    title: 'Demo',
    description: 'A demo server.',
    version: '1.0.0',
    repository: { url: 'https://github.com/example/demo-mcp', source: 'github' },
    packages: [pypi('demo-mcp')],
  })],
  metadata: { count: 1 },
};

function fakeFetch(answer) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    return typeof answer === 'function' ? answer(url, opts) : answer;
  };
  fn.calls = calls;
  return fn;
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('an over-long term or a bad page mark is refused with a fixed sentence and no request', async () => {
  const f = fakeFetch(json(SAMPLE));
  assert.deepEqual(await searchRegistry('x'.repeat(MAX_TERM + 1), { fetch: f }), { ok: false, reason: LONG_TERM });
  for (const bad of ['a b', 'x\n', 'ä', 'x'.repeat(2001), 42, {}, ['x']]) {
    assert.deepEqual(await ask('', bad, { fetch: f }), { ok: false, reason: FAILED }, JSON.stringify(bad));
  }
  assert.equal(f.calls.length, 0);
});

test('without a term the whole list is asked for, and the next page by the mark of the one before', async () => {
  for (const term of ['', '   ', null, undefined, 42, {}, '\u0000\u0007']) {
    const f = fakeFetch(json({ ...SAMPLE, metadata: { nextCursor: 'mark.1/x+y=' } }));
    const res = await searchRegistry(term, { fetch: f });
    assert.equal(res.cursor, 'mark.1/x+y=');
    assert.deepEqual([...new URL(f.calls[0].url).searchParams.keys()].sort(), ['limit', 'version'], JSON.stringify(term));
    await ask(term, res.cursor, { fetch: f });
    assert.equal(new URL(f.calls[1].url).searchParams.get('cursor'), 'mark.1/x+y=');
  }
  for (const nextCursor of ['a b', 7, null, 'x'.repeat(2001)]) {
    const res = await searchRegistry('', { fetch: fakeFetch(json({ ...SAMPLE, metadata: { nextCursor } })) });
    assert.equal('cursor' in res, false, JSON.stringify(nextCursor));
  }
});

test('the request is one GET to GitHub\'s fixed https endpoint, the term encoded as its only variable part', async () => {
  const f = fakeFetch(json(SAMPLE));
  await searchRegistry('a&b=c #d e?f', { fetch: f });
  assert.equal(f.calls.length, 1);
  const url = new URL(f.calls[0].url);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.origin + url.pathname, SOURCES.github.endpoint);
  assert.equal(url.hash, '');
  assert.deepEqual([...url.searchParams.keys()].sort(), ['limit', 'search', 'version']);
  assert.equal(url.searchParams.get('search'), 'a&b=c #d e?f');
  assert.equal(url.searchParams.get('version'), 'latest');
  assert.equal(url.searchParams.get('limit'), String(MAX_RESULTS));
  const opts = f.calls[0].opts;
  assert.equal(opts.method, 'GET');
  assert.equal(opts.redirect, 'error');
  assert.match(opts.headers['user-agent'], /switchboard/);
  assert.ok(opts.signal);
  assert.equal(requestUrl('github', 'a&b=c #d e?f'), f.calls[0].url);
});

test('a well-shaped reply becomes results with a source and built commands', async () => {
  const res = await searchRegistry('demo', { fetch: fakeFetch(json(SAMPLE)) });
  assert.deepEqual(res, {
    ok: true,
    from: 'github',
    results: [{
      name: 'io.github.example/demo-mcp',
      title: 'Demo',
      description: 'A demo server.',
      source: 'https://github.com/example/demo-mcp',
      packages: [{
        registry: 'pypi',
        identifier: 'demo-mcp',
        commands: [{ runtime: 'uv', install: 'uv tool install demo-mcp' }, { runtime: 'pipx', install: 'pipx install demo-mcp' }],
      }],
    }],
  });
});

test('a redirect, a thrown fetch, a timeout, a non-JSON body, an over-size body and a non-200 give the fixed sentence', async () => {
  const cases = {
    'redirect status': fakeFetch(new Response('', { status: 302, headers: { location: 'https://elsewhere.invalid/' } })),
    'redirect refused by fetch': fakeFetch(() => { throw new TypeError('fetch failed: redirect mode is set to error'); }),
    'network error': fakeFetch(() => { const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; }),
    'non-200': fakeFetch(json({ error: 'nope' }, 500)),
    'not JSON': fakeFetch(new Response('<html>hi</html>', { status: 200 })),
    'wrong shape': fakeFetch(json({ servers: 'many' })),
    'no body': fakeFetch({ status: 200, body: null }),
  };
  for (const [label, f] of Object.entries(cases)) {
    assert.deepEqual(await searchRegistry('demo', { fetch: f }), { ok: false, reason: FAILED }, label);
  }

  const big = fakeFetch(new Response('x'.repeat(5000), { status: 200 }));
  assert.deepEqual(await searchRegistry('demo', { fetch: big, maxBytes: 1000 }), { ok: false, reason: FAILED });

  const hang = fakeFetch((_url, opts) => new Promise((_resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  assert.deepEqual(await searchRegistry('demo', { fetch: hang, timeoutMs: 20 }), { ok: false, reason: FAILED });

  // The headers arrived and the body stalls: the same timeout ends the read (a real fetch errors its body on abort).
  const stalled = fakeFetch((_url, opts) => ({
    status: 200,
    body: new ReadableStream({
      start(controller) { opts.signal.addEventListener('abort', () => controller.error(new Error('aborted'))); },
    }),
  }));
  assert.deepEqual(await searchRegistry('demo', { fetch: stalled, timeoutMs: 20 }), { ok: false, reason: FAILED });
});

test('the raw error goes to the log at debug, and the term is never logged', async () => {
  const lines = [];
  const log = { debug: (m) => lines.push(['debug', m]), info: (m) => lines.push(['info', m]), warn: (m) => lines.push(['warn', m]) };
  await searchRegistry('secret-term', { fetch: fakeFetch(json({}, 503)), log });
  assert.ok(lines.some(([lvl, m]) => lvl === 'debug' && /503/.test(m)));
  await searchRegistry('secret-term', { fetch: fakeFetch(json(SAMPLE)), log });
  assert.ok(lines.every(([, m]) => !m.includes('secret-term')), JSON.stringify(lines));
  // An error page that echoes the query: the parse failure is worded here, so the body never reaches the log.
  await searchRegistry('secret-term', { fetch: fakeFetch(new Response('<p>No results for secret-term</p>', { status: 200 })), log });
  assert.ok(lines.every(([, m]) => !m.includes('secret-term')), JSON.stringify(lines));
  assert.ok(lines.every(([lvl]) => lvl === 'debug'));
});

test('every invisible character class is removed, and a cut never splits a surrogate pair', async () => {
  const cp = (...points) => String.fromCodePoint(...points);
  // a tag-character run spelling "hi", a soft hyphen, the Arabic letter mark, word joiner, BOM
  const hidden = cp(0xE0001, 0xE0068, 0xE0069, 0xE007F) + cp(0xAD) + cp(0x61C) + cp(0x2060) + cp(0xFEFF);
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: [row({ name: 'a' + hidden + 'b' })] })) });
  assert.equal(res.results[0].name, 'ab');
  // A line or paragraph separator reads as a break between words, so it becomes a space like a newline does.
  const lines = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: [row({ name: 'a' + cp(0x2028) + 'b' + cp(0x2029) + 'c' })] })) });
  assert.equal(lines.results[0].name, 'a b c');

  const emoji = cp(0x1F600);
  const long = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: [row({ name: emoji.repeat(300) })] })) });
  const name = long.results[0].name;
  assert.equal(Array.from(name).length, 200);
  assert.ok(Array.from(name).slice(0, -1).every(ch => ch === emoji), 'no lone surrogate before the ellipsis');
});

test('markup in a name stays text, capped, without control or bidi characters', async () => {
  const name = '<img src=x onerror=alert(1)>\u0000\u001b[31m\u202Eevil\u200B' + 'n'.repeat(500);
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: [row({ name, description: 'line\r\nbreak' })] })) });
  assert.equal(res.ok, true);
  const got = res.results[0];
  assert.ok(got.name.startsWith('<img src=x onerror=alert(1)>[31mevil'));
  assert.ok(got.name.length <= 200);
  assert.doesNotMatch(got.name, /[\u0000-\u001F\u202E\u200B]/);
  assert.equal(got.description, 'line break');
});

test('a command is built only for a pypi or npm package with a safe identifier', async () => {
  const packages = [
    pypi('safe-name'),
    pypi('bad name'),
    pypi('x;rm'),
    pypi('$(whoami)'),
    pypi('@scope'),
    pypi('pkg[extra]'),
    pypi('-flag'),
    { registryType: 'npm', identifier: '@demo/left-pad', transport: { type: 'stdio' }, runtimeHint: 'npx', runtimeArguments: [{ value: '; rm -rf ~' }] },
    { registryType: 'pypi', identifier: 'hinted', runtimeHint: 'uvx', runtimeArguments: [{ value: '; rm -rf ~' }] },
    { registryType: 'oci', identifier: 'docker.io/x/y:1' },
    { registryType: 'pypi' },
    'not an object',
  ];
  // Two servers: one server keeps at most eight packages.
  const servers = [row({ name: 'n', packages: packages.slice(0, 6) }), row({ name: 'm', packages: packages.slice(6) })];
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers })) });
  const pk = res.results.flatMap(r => r.packages);
  const byId = Object.fromEntries(pk.map(p => [p.identifier, p]));
  assert.deepEqual(byId['safe-name'].commands.map(c => c.install), ['uv tool install safe-name', 'pipx install safe-name']);
  assert.deepEqual(byId.hinted.commands.map(c => c.install), ['uv tool install hinted', 'pipx install hinted']);
  assert.deepEqual(byId['@demo/left-pad'].commands, [{ runtime: 'npm', install: 'npm install -g "@demo/left-pad"' }]);
  for (const id of ['bad name', 'x;rm', '$(whoami)', '@scope', 'pkg[extra]', '-flag', 'docker.io/x/y:1']) {
    assert.ok(byId[id], `${id} is kept as text`);
    assert.equal(byId[id].commands, undefined, `${id} gets no command`);
  }
  assert.equal(pk.length, 10, 'the package without an identifier and the non-object are dropped');
  assert.ok(pk.every(p => Object.keys(p).every(k => ['registry', 'identifier', 'commands'].includes(k))));
});

test('a source that is not https, or carries credentials, is dropped', async () => {
  // Built through URL so the test source holds no `name@host` literal.
  const withCredentials = new URL('https://github.com/x/y');
  withCredentials.username = 'user';
  withCredentials.password = 'pw';
  const servers = [
    row({ name: 'a', repository: { url: 'http://github.com/x/y' } }),
    row({ name: 'b', repository: { url: 'javascript:alert(1)' } }),
    row({ name: 'c', repository: { url: withCredentials.href } }),
    row({ name: 'd', repository: { url: 'file:///etc/passwd' } }),
    row({ name: 'e', repository: 'https://github.com/x/y' }),
    row({ name: 'f', repository: { url: 'https://github.com/x/f' } }),
  ];
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers })) });
  assert.deepEqual(res.results.map(r => [r.name, r.source]), [
    ['a', undefined], ['b', undefined], ['c', undefined], ['d', undefined], ['e', undefined], ['f', 'https://github.com/x/f'],
  ]);
});

test('a server keeps at most eight packages', async () => {
  const packages = Array.from({ length: 12 }, (_, i) => pypi(`p${i}`));
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: [row({ name: 'n', packages })] })) });
  assert.deepEqual(res.results[0].packages.map(p => p.identifier), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
});

test('rows without a name are dropped and the count is capped', async () => {
  const servers = [{ server: {} }, { nope: 1 }, null, ...Array.from({ length: MAX_RESULTS + 10 }, (_, i) => row({ name: `s${i}` }))];
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers })) });
  assert.ok(res.results.length <= MAX_RESULTS);
  assert.ok(res.results.every(r => /^s\d+$/.test(r.name)));
});

test('nothing in the reply carries a header, the URL or an unknown field from the request or the registry', async () => {
  const server = { ...SAMPLE.servers[0].server, extra: 'leak', _meta: { x: 1 }, remotes: [{ type: 'sse', url: 'http://r.invalid', headers: [{ value: 'leak' }] }] };
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: [row(server)] })) });
  const text = JSON.stringify(res);
  for (const needle of ['switchboard-mcp-registry', 'leak', 'registry.modelcontextprotocol.io', 'r.invalid', 'isLatest']) {
    assert.ok(!text.includes(needle), needle);
  }
  assert.deepEqual(Object.keys(res.results[0]).sort(), ['description', 'name', 'packages', 'source', 'title']);
  assert.deepEqual(Object.keys(res).sort(), ['from', 'ok', 'results']);
});

// GitHub's own figures sit in the publisher's part of a row.
const PUBLISHER = 'io.modelcontextprotocol.registry/publisher-provided';
const starred = (name, github) => ({ server: { name, _meta: { [PUBLISHER]: { github } } } });

test('licence and stars come from GitHub\'s rows only, and only in the right shape', async () => {
  const servers = [
    starred('a', { license: 'MIT License', stargazerCount: 5, readme: 'leak' }),
    starred('b', { license: 7, stargazerCount: '5' }), starred('c', { stargazerCount: -1 }), starred('d', 'x'),
  ];
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers })) });
  assert.deepEqual(res.results, [
    { name: 'a', licence: 'MIT License', stars: 5, packages: [] }, { name: 'b', packages: [] }, { name: 'c', packages: [] }, { name: 'd', packages: [] },
  ]);
  // In the official registry the publisher writes that field, so a made-up figure must not be shown.
  const f = fakeFetch((url) => (url.startsWith(SOURCES.github.endpoint) ? json({}, 503) : json({ servers })));
  const official = await searchRegistry('demo', { fetch: f });
  assert.equal(official.from, 'official');
  assert.ok(official.results.every(r => !('stars' in r) && !('licence' in r)));
});

test('a remote server keeps its https addresses, with the parts the user fills in', async () => {
  const credentials = new URL('https://r.invalid/mcp');
  credentials.username = 'user';
  const urls = ['https://r.invalid/mcp', 'https://{region}.r.invalid/{id}', 'http://r.invalid', 'javascript:alert(1)', credentials.href, 'https://r.invalid/a b', 7, `https://r.invalid/{${'a'.repeat(600)}}`];
  const one = (url) => row({ name: 'n', remotes: [{ type: 'streamable-http', url }] });
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: urls.map(one) })) });
  assert.deepEqual(res.results.map(r => r.remotes), [[urls[0]], [urls[1]], undefined, undefined, undefined, undefined, undefined, undefined]);
  const many = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: [row({ name: 'n', remotes: Array(9).fill({ url: urls[0] }) })] })) });
  assert.equal(many.results[0].remotes.length, 4);
});

test('a server that was taken down is dropped, a deprecated one says so', async () => {
  const withStatus = (name, status) => ({ server: { name }, _meta: { 'io.modelcontextprotocol.registry/official': { status } } });
  const res = await searchRegistry('demo', { fetch: fakeFetch(json({ servers: [withStatus('a', 'deleted'), withStatus('b', 'deprecated'), withStatus('c', 'active')] })) });
  assert.deepEqual(res.results, [{ name: 'b', deprecated: true, packages: [] }, { name: 'c', packages: [] }]);
});

test('a search goes to the official registry when GitHub does not answer; a list or a further page does not', async () => {
  const asked = [];
  const f = fakeFetch((url) => { asked.push(new URL(url).host); return url.startsWith(SOURCES.github.endpoint) ? json({}, 500) : json({ ...SAMPLE, metadata: { nextCursor: 'x' } }); });
  const [github, official] = [SOURCES.github, SOURCES.official].map(s => new URL(s.endpoint).host);
  const res = await searchRegistry('demo', { fetch: f });
  assert.deepEqual([res.ok, res.from, res.results.length, 'cursor' in res], [true, 'official', 1, false]);
  assert.deepEqual(asked.splice(0), [github, official]);
  assert.deepEqual(await searchRegistry('', { fetch: f }), { ok: false, reason: FAILED });
  assert.deepEqual(await ask('demo', 'mark', { fetch: f }), { ok: false, reason: FAILED });
  assert.deepEqual(asked.splice(0), [github, github]);
  await searchRegistry('demo', { fetch: fakeFetch((url) => { asked.push(new URL(url).host); return json(SAMPLE); }) });
  assert.deepEqual(asked, [github], 'the second host is not told a term the first one answered');
});

test('too many requests has its own sentence, also when the fallback fails', async () => {
  assert.deepEqual(await searchRegistry('', { fetch: fakeFetch(() => json({}, 429)) }), { ok: false, reason: BUSY });
  const f = fakeFetch((url) => (url.startsWith(SOURCES.github.endpoint) ? json({}, 429) : json({}, 500)));
  assert.deepEqual(await searchRegistry('demo', { fetch: f }), { ok: false, reason: BUSY });
});

test('an answer of GitHub is kept for five minutes, a failure and a fallback are not', async () => {
  let up = true;
  const f = fakeFetch((url) => (url.startsWith(SOURCES.github.endpoint) && !up ? json({}, 500) : json(SAMPLE)));
  init({ fetch: f, log: null });
  await searchKept('demo', undefined, 0);
  await searchKept(' demo ', '', KEEP_MS - 1);
  assert.equal(f.calls.length, 1, 'kept, whatever space is around it');
  await searchKept('demo', undefined, -1);
  assert.equal(f.calls.length, 2, 'asked again when the clock went back');
  await searchKept('demo', undefined, 0);
  f.calls.length = 1;
  await searchKept('demo', 'mark', 1);
  assert.equal(f.calls.length, 2, 'another page is another answer');
  await searchKept('demo', undefined, KEEP_MS);
  assert.equal(f.calls.length, 3, 'asked again after that');
  up = false;
  await searchKept('other', undefined, 0);
  await searchKept('other', undefined, 1);
  assert.equal(f.calls.length, 7, 'GitHub is asked first again each time');
  for (let i = 0; i < 25; i++) { up = true; await searchKept(`t${i}`, undefined, 0); }
  const before = f.calls.length;
  await searchKept('t0', undefined, 1);
  assert.equal(f.calls.length, before + 1, 'the oldest answers go');
  await searchKept('t24', undefined, 1);
  assert.equal(f.calls.length, before + 1);
  init({});
});

test('the IPC is one handler named after the module, and it uses the fetch init gave it', async () => {
  const handlers = {};
  registerIpc({ handle: (name, fn) => { handlers[name] = fn; } });
  assert.deepEqual(Object.keys(handlers), ['mcp-registry-search']);
  const f = fakeFetch(json(SAMPLE));
  init({ fetch: f, log: null });
  const res = await handlers['mcp-registry-search']({}, 'demo');
  assert.equal(res.ok, true);
  await handlers['mcp-registry-search']({}, 'demo', 'mark');
  assert.equal(new URL(f.calls[1].url).searchParams.get('cursor'), 'mark');
  assert.equal(f.calls.length, 2);
  init({});
});

test('a package of another index keeps its name and gets no command: uv and pipx would take that name from PyPI', async () => {
  const at = (registryBaseUrl) => ({ ...pypi('demo-mcp'), registryBaseUrl });
  const f = fakeFetch(json({ servers: [row({ name: 'x', packages: [at('https://pypi.org'), at('https://pypi.org/simple'), at('https://index.example.invalid'), at('https://pypi.org.example.invalid'), at(7)] })] }));
  const { results } = await searchRegistry('x', { fetch: f });
  assert.deepEqual(results[0].packages.map(p => !!p.commands), [true, true, false, false, false]);
});

test('npm: only its own registry, and only a name npm takes as a name', async () => {
  const npm = (identifier, registryBaseUrl) => ({ registryType: 'npm', identifier, ...(registryBaseUrl ? { registryBaseUrl } : {}) });
  const commandOf = async (p) => {
    const f = fakeFetch(json({ servers: [row({ name: 'x', packages: [p] })] }));
    const { results } = await searchRegistry('x', { fetch: f });
    return (results[0].packages[0].commands || []).map(c => c.install);
  };
  assert.deepEqual(await commandOf(npm('demo', 'https://registry.npmjs.org')), ['npm install -g demo']);
  for (const p of [npm('demo', 'https://pypi.org'), npm('demo', 'https://npm.example.invalid'), npm('@demo'), npm('@a/b/c'), npm('a/b'), npm('@A/b'), npm('demo.tgz'), npm('@a/b.tar.gz'), npm('demo.tar-gz'), npm('demo.tar0gz'), npm('node_modules'), npm('favicon.ico'), npm('demo@1.0'),
    npm('@a/$(x)'), npm('@a/"b'), npm('@-a/b'), npm('../x'), npm('.x'), { ...pypi('demo'), registryBaseUrl: 'https://registry.npmjs.org' }]) assert.deepEqual(await commandOf(p), [], JSON.stringify(p));
});
