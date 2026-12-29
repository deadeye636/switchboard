'use strict';
// The list of MCP servers behind the Marketplace (#790, #977, spec 38): GitHub's MCP registry, and the official one as
// the fallback of a search.
//
// Two fixed hosts over https, one GET each. The first page is asked for when the Marketplace is first shown, a search
// only when the user presses Search (D4). The search term and the page mark a reply gave are the variable parts of the
// request, and the term is the only thing of the user's that leaves the machine. Everything that comes back is
// third-party data: it is validated field by field against the shape recorded in spec 38 ("Registry facts"), and
// whatever does not fit is dropped, never passed through. Strings are stripped of control characters and capped here;
// the renderer still sets them as text.
//
// Why two: the official registry says it is not meant to be queried by host applications directly, and it has no order
// by use. GitHub's answers in the same format, sorted by stars, with the licence. It allows few requests in a row
// (`x-ratelimit-limit: 10` when measured) and says its answers hold for five minutes, so a reply is kept that long.
//
// A result gets install commands only when main builds them itself (D10): a `pypi` or `npm` package whose identifier
// passes that registry's name rule AND the catalog's token rule (`commandLine`, D9). No command text from the registry is ever
// forwarded. Nothing is run.
//
// Electron-free and db-free: `fetch` and `log` arrive through `init` or the options of `searchRegistry`, so
// `node --test` loads it with a fake fetch and no network.

const { MANAGER_REGISTRY, commandLine } = require('../shared/mcp-addon-catalog');
const { readableError } = require('./readable-error');

// GitHub's entries carry their readme, 1.3 MB for one page of 30 when measured (2026-12-29): more bytes, more time.
const SOURCES = {
  github: { endpoint: 'https://api.mcp.github.com/v0.1/servers', maxBytes: 8 * 1024 * 1024, timeoutMs: 30000 },
  official: { endpoint: 'https://registry.modelcontextprotocol.io/v0.1/servers', maxBytes: 1024 * 1024, timeoutMs: 15000 },
};
const USER_AGENT = 'switchboard-mcp-registry';
const KEEP_MS = 5 * 60 * 1000;
const MAX_KEPT = 20;
const MAX_TERM = 100;
const MAX_RESULTS = 30;
const MAX_PACKAGES = 8;
const MAX_REMOTES = 4;
// Text caps count code points (`cleanText`); `identifier` and `source` are checked by `.length`, since a valid one is
// ASCII and anything longer is dropped rather than cut.
const CAPS = { name: 200, title: 200, description: 600, identifier: 214, source: 500, registry: 32, licence: 100 };

const FAILED = 'The server list could not be loaded.';
const BUSY = 'The registry takes only a few requests in a row. Try again in a minute.';
const LONG_TERM = `A search may be at most ${MAX_TERM} characters long.`;

// The mark a reply gives for its next page. Opaque, so only its characters and length are checked.
const CURSOR = /^[\x21-\x7e]{1,2000}$/;
// The PyPI project-name rule (PEP 508 / packaging's canonical form before normalisation).
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
// npm's own rule for a new name. A name that ends like an archive is refused, because npm would take it for a file; its
// test has an unescaped dot (`tar.gz`), and so has this one. Two names npm calls invalid.
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const NPM_FILE = /\.(?:tgz|tar.gz|tar)$/;
const NPM_REFUSED = new Set(['node_modules', 'favicon.ico']);
const NAME_OK = { pypi: (id) => PYPI_NAME.test(id), npm: (id) => NPM_NAME.test(id) && !NPM_FILE.test(id) && !NPM_REFUSED.has(id) };
const HOSTS = { pypi: 'pypi.org', npm: 'registry.npmjs.org' };
// Control (C0, DEL, C1), format (zero-width, bidi, soft hyphen, the tag characters used to smuggle ASCII) and the line
// and paragraph separators: anything that is invisible or can make a name read as something else.
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

let ctx = { fetch: null, log: null };
const kept = new Map(); // term and page mark -> { at, reply } of an answer GitHub gave

function init(deps = {}) {
  ctx = {
    fetch: typeof deps.fetch === 'function' ? deps.fetch : null,
    log: deps.log || null,
  };
  kept.clear();
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** A registry string -> one line of text with no control characters, trimmed and capped; anything else -> ''. */
function cleanText(v, cap) {
  if (typeof v !== 'string') return '';
  const text = v.replace(/[\t\n\r\p{Zl}\p{Zp}]+/gu, ' ').replace(CONTROL, '').trim();
  const chars = Array.from(text);   // by code point, so a cut never splits a surrogate pair
  return chars.length > cap ? chars.slice(0, cap - 1).join('') + '…' : text;
}

/** An `https` URL as a string, or '' — never another scheme, never credentials in it. */
function httpsUrl(v) {
  if (typeof v !== 'string' || v.length > CAPS.source) return '';
  try {
    const url = new URL(v);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.href;
  } catch {
    return '';
  }
}

/** Where a remote server answers, as text: `https` only, no credentials. `{name}` parts are the user's to fill in. */
function remoteUrl(v) {
  if (typeof v !== 'string' || v.length > CAPS.source || !/^[\x21-\x7e]+$/.test(v)) return '';
  return httpsUrl(v.replace(/\{[A-Za-z0-9_-]+\}/g, 'x')) ? v : '';
}

const COMMANDS = {
  uv: { install: ['uv', 'tool', 'install'], update: ['uv', 'tool', 'upgrade'], remove: ['uv', 'tool', 'uninstall'] },
  pipx: { install: ['pipx', 'install'], update: ['pipx', 'upgrade'], remove: ['pipx', 'uninstall'] },
  // `npm update -g` stays within a version range, so an update is an install of the latest one.
  npm: { install: ['npm', 'install', '-g'], update: ['npm', 'install', '-g'], remove: ['npm', 'uninstall', '-g'] },
};

/** The line that does `action` (install, update, remove) to one package, or null when a part does not pass (D10). */
function packageCommand(action, runtime, identifier) {
  const argv = Object.hasOwn(COMMANDS, runtime) && Object.hasOwn(COMMANDS[runtime], action) ? COMMANDS[runtime][action] : null;
  if (!argv || typeof identifier !== 'string' || identifier.length > CAPS.identifier || !NAME_OK[MANAGER_REGISTRY[runtime]](identifier)) return null;
  const name = runtime === 'npm' && action === 'update' ? `${identifier}@latest` : identifier;
  try {
    // PowerShell reads a bare `@scope` as splatting, which is why D9 refuses it. In double quotes the name is plain text
    // to PowerShell, cmd.exe and the POSIX shells alike: it passed the rule above, so it holds nothing they expand.
    return name.startsWith('@') ? `${commandLine(argv)} "${name}"` : commandLine([...argv, name]);
  } catch {
    return null;
  }
}

/** The install commands main builds for one package, or none (D10). */
function commandsFor(registry, identifier) {
  return Object.keys(COMMANDS).filter((runtime) => MANAGER_REGISTRY[runtime] === registry)
    .map((runtime) => ({ runtime, install: packageCommand('install', runtime, identifier) })).filter((c) => c.install);
}

/** Whether a package comes from the registry its manager asks: it would take the same name from there, whatever index it names. */
function fromOwnRegistry(registry, baseUrl) {
  if (baseUrl === undefined || baseUrl === null || baseUrl === '') return true;
  try { return new URL(baseUrl).hostname === HOSTS[registry]; } catch { return false; }
}

function packageOf(raw) {
  if (!isPlainObject(raw)) return null;
  const registry = cleanText(raw.registryType, CAPS.registry);
  const identifier = typeof raw.identifier === 'string' ? raw.identifier.replace(CONTROL, '').trim() : '';
  if (!registry || !identifier || identifier.length > CAPS.identifier) return null;
  const pkg = { registry, identifier };
  const commands = fromOwnRegistry(raw.registryType, raw.registryBaseUrl) ? commandsFor(raw.registryType, identifier) : [];
  if (commands.length) pkg.commands = commands;
  return pkg;
}

const PUBLISHER_META = 'io.modelcontextprotocol.registry/publisher-provided';
const OFFICIAL_META = 'io.modelcontextprotocol.registry/official';

/** One `{ server, _meta }` row -> a result, or null when it lacks a name or was taken down. */
function resultOf(row, from) {
  const server = isPlainObject(row) && isPlainObject(row.server) ? row.server : null;
  if (!server) return null;
  const name = cleanText(server.name, CAPS.name);
  if (!name) return null;
  const status = isPlainObject(row._meta) && isPlainObject(row._meta[OFFICIAL_META]) ? row._meta[OFFICIAL_META].status : '';
  if (status === 'deleted') return null;
  const result = { name };
  if (status === 'deprecated') result.deprecated = true;
  const title = cleanText(server.title, CAPS.title);
  if (title) result.title = title;
  const description = cleanText(server.description, CAPS.description);
  if (description) result.description = description;
  const source = isPlainObject(server.repository) ? httpsUrl(server.repository.url) : '';
  if (source) result.source = source;
  // GitHub's own figures. In the official registry the same field is whatever the publisher wrote, so it is not read there.
  const meta = from === 'github' && isPlainObject(server._meta) ? server._meta[PUBLISHER_META] : null;
  const github = isPlainObject(meta) && isPlainObject(meta.github) ? meta.github : {};
  const licence = cleanText(github.license, CAPS.licence);
  if (licence) result.licence = licence;
  if (Number.isSafeInteger(github.stargazerCount) && github.stargazerCount >= 0) result.stars = github.stargazerCount;
  const packages = (Array.isArray(server.packages) ? server.packages : []).slice(0, MAX_PACKAGES).map(packageOf).filter(Boolean);
  result.packages = packages;
  const remotes = (Array.isArray(server.remotes) ? server.remotes : []).slice(0, MAX_REMOTES)
    .map((r) => (isPlainObject(r) ? remoteUrl(r.url) : '')).filter(Boolean);
  if (remotes.length) result.remotes = remotes;
  return result;
}

/** The request URL: a fixed endpoint, the term and the page mark as its only variable parts. */
function requestUrl(from, term, cursor) {
  const url = new URL(SOURCES[from].endpoint);
  if (term) url.searchParams.set('search', term);
  if (cursor) url.searchParams.set('cursor', cursor);
  url.searchParams.set('version', 'latest');
  url.searchParams.set('limit', String(MAX_RESULTS));
  return url.href;
}

/** A response body as text, read as a stream and refused past `max` bytes. */
async function readCapped(res, max) {
  if (!res.body || typeof res.body.getReader !== 'function') throw new Error('response has no readable body');
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      try { await reader.cancel(); } catch { /* the cap is the answer either way */ }
      throw new Error(`response over ${max} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/** Ask one registry. -> { ok: true, from, results, cursor? } | { ok: false, reason }. Never throws. */
async function ask(from, term, cursor, { doFetch, log, timeoutMs, maxBytes }) {
  const ctl = new AbortController();
  // Not unref'd: it is cleared in `finally`, and it is what ends a request that would otherwise wait forever.
  const timer = setTimeout(() => ctl.abort(), timeoutMs || SOURCES[from].timeoutMs);
  try {
    const res = await doFetch(requestUrl(from, term, cursor), {
      method: 'GET',
      redirect: 'error',
      signal: ctl.signal,
      headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    });
    if (res && res.status === 429) {
      if (log && log.debug) log.debug(`[mcp-registry] ${from} is rate limited`);
      return { ok: false, reason: BUSY };
    }
    if (!res || res.status !== 200 || res.redirected) throw new Error(`registry answered ${res && res.status}`);
    const raw = await readCapped(res, maxBytes || SOURCES[from].maxBytes);
    let body;
    // A fixed message: a parse error quotes the body, and an error page may echo the term.
    try { body = JSON.parse(raw); } catch { throw new Error('registry reply is not JSON'); }
    if (!isPlainObject(body) || !Array.isArray(body.servers)) throw new Error('registry reply is not { servers: [] }');
    const results = body.servers.slice(0, MAX_RESULTS).map((row) => resultOf(row, from)).filter(Boolean);
    if (log && log.debug) log.debug(`[mcp-registry] ${from} answered ${results.length} server(s)`);
    const reply = { ok: true, from, results };
    // Only GitHub's list is paged: the official one is asked for one search and has no order worth paging through.
    const next = from === 'github' && isPlainObject(body.metadata) ? body.metadata.nextCursor : '';
    if (typeof next === 'string' && CURSOR.test(next)) reply.cursor = next;
    return reply;
  } catch (err) {
    // The raw error goes to the log at debug; the reply is a fixed sentence. The term is never logged.
    return { ok: false, reason: readableError(err, FAILED, log || undefined) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A page of servers: the most starred without a term, else what matches it. GitHub's registry answers; when it does not,
 * a search goes to the official one, and a list without a term says it failed (that one starts at the letter "a").
 * -> { ok: true, from: 'github' | 'official', results, cursor? } | { ok: false, reason }. Never throws.
 * @param {string} [term]
 * @param {string} [cursor] the `cursor` of the reply before
 * @param {{ fetch?: Function, log?: object, timeoutMs?: number, maxBytes?: number }} [opts]
 */
async function searchRegistry(term, cursor, opts = {}) {
  const text = typeof term === 'string' ? term.replace(CONTROL, '').trim() : '';
  if (text.length > MAX_TERM) return { ok: false, reason: LONG_TERM };
  const page = cursor == null || cursor === '' ? '' : cursor;
  if (page && !(typeof page === 'string' && CURSOR.test(page))) return { ok: false, reason: FAILED };
  const doFetch = opts.fetch || globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, reason: FAILED };
  const how = { ...opts, doFetch, log: opts.log || null };
  const reply = await ask('github', text, page, how);
  if (reply.ok || !text || page) return reply;
  const second = await ask('official', text, '', how);
  return second.ok ? second : reply;
}

/** `searchRegistry`, with an answer of GitHub's kept for the five minutes it is good for. */
async function searchKept(term, cursor, now = Date.now()) {
  const key = JSON.stringify([typeof term === 'string' ? term.trim() : '', cursor || '']);
  const hit = kept.get(key);
  // A clock set back would make an answer look new for as long as it was set back.
  if (hit && now >= hit.at && now - hit.at < KEEP_MS) return hit.reply;
  const reply = await searchRegistry(term, cursor, { fetch: ctx.fetch || undefined, log: ctx.log });
  if (reply.ok && reply.from === 'github') {
    kept.delete(key);
    kept.set(key, { at: now, reply });
    if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
  }
  return reply;
}

function registerIpc(ipc) {
  ipc.handle('mcp-registry-search', (_event, term, cursor) => searchKept(term, cursor));
}

module.exports = { init, registerIpc, packageCommand, searchRegistry, searchKept, requestUrl, SOURCES, FAILED, BUSY, LONG_TERM, MAX_TERM, MAX_RESULTS, KEEP_MS };
