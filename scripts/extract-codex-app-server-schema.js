// Extract from Codex' app-server schema what the native Codex backend relies on (#734, spec 49 "Regression coverage").
//
// Codex generates the JSON Schema of its app-server protocol (`codex app-server generate-json-schema`): no account, no
// model turn, about 700 kB per version. The extract keeps the part reachable from `NEEDED` below, without its prose, so
// it can be committed and a test can check every message the backend builds against a version nobody has installed
// (`test/codex-app-server-schema.test.js`). Generated twice per version: the plain schema is what any client may use, and
// what only the `--experimental` one has needs `capabilities.experimentalApi` at `initialize`. The extract holds both and
// says which is which.
//
// Usage: node scripts/extract-codex-app-server-schema.js [--out=<dir>] <version|installed>...
//   versions   x.y.z runs `npx -y @openai/codex@<version>`; `installed` runs the Codex the native backend would start.
//   --out      Where `<version>.json` goes. Default: test/fixtures/codex-app-server.
//
// The result depends on the version alone (keys sorted), so a run on a committed version changes no file.
'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveExecutable } = require('../src/backends/codex-native/executable');
const { parseVersion } = require('../src/backends/cli-version');

const GENERATE_TIMEOUT_MS = 300000;
const BUNDLE = 'codex_app_server_protocol.schemas.json';

// What the native backend uses, and the one list of it: the extract is what these reach, and the schema comparison
// (`scripts/measure-codex-app-server-schema.js`) reports what a version lacks of them. The backend starts using another
// method, field or value: add it here and extract again.
const NEEDED = {
  requests: ['initialize', 'thread/start', 'thread/resume', 'thread/fork', 'thread/read', 'thread/turns/list',
    'thread/items/list', 'thread/compact/start', 'thread/settings/update', 'turn/start', 'turn/steer', 'turn/interrupt', 'model/list',
    'config/mcpServer/reload', 'skills/list'],
  clientNotifications: ['initialized'],
  serverRequests: ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
    'item/tool/requestUserInput', 'mcpServer/elicitation/request'],
  notifications: ['error', 'warning', 'deprecationNotice', 'configWarning', 'thread/started', 'thread/status/changed',
    'thread/settings/updated', 'thread/tokenUsage/updated', 'turn/started', 'turn/completed', 'turn/plan/updated', 'item/started', 'item/completed',
    'item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta',
    'item/commandExecution/outputDelta', 'serverRequest/resolved', 'mcpServer/startupStatus/updated'],
  fields: {
    ThreadStartParams: ['threadSource', 'cwd', 'model', 'approvalPolicy', 'sandbox', 'approvalsReviewer', 'config'],
    ThreadResumeParams: ['threadId', 'excludeTurns', 'cwd', 'model', 'approvalPolicy', 'sandbox', 'approvalsReviewer'],
    ThreadForkParams: ['threadId', 'threadSource', 'excludeTurns', 'cwd', 'model', 'approvalPolicy', 'sandbox', 'approvalsReviewer'],
    ThreadSettingsUpdateParams: ['threadId', 'collaborationMode', 'model', 'effort'],
    Model: ['model', 'displayName', 'description', 'hidden', 'isDefault', 'defaultReasoningEffort', 'supportedReasoningEfforts'],
    ThreadSettings: ['collaborationMode', 'model', 'effort'],
    TurnStartParams: ['threadId', 'input', 'model', 'effort'],
    TurnSteerParams: ['threadId', 'expectedTurnId', 'input'],
    TurnInterruptParams: ['threadId', 'turnId'],
    ThreadItemsListParams: ['threadId', 'cursor', 'limit', 'sortDirection'],
    InitializeCapabilities: ['experimentalApi'],
    Thread: ['id', 'path', 'threadSource'],
    SkillsListParams: ['cwds'],
  },
  values: {
    TurnStatus: ['completed', 'interrupted', 'failed'],
    AskForApproval: ['untrusted', 'on-request', 'never'],
    SortDirection: ['desc'],
    ModeKind: ['default', 'plan'],
    SandboxMode: ['read-only', 'workspace-write', 'danger-full-access'],
    ApprovalsReviewer: ['user', 'auto_review'],
    CommandExecutionApprovalDecision: ['accept', 'acceptForSession', 'decline', 'cancel'],
    FileChangeApprovalDecision: ['accept', 'acceptForSession', 'decline', 'cancel'],
    UserInput: ['text', 'image', 'localImage', 'skill'],
    ThreadItem: ['userMessage', 'agentMessage', 'reasoning', 'plan', 'commandExecution', 'fileChange', 'mcpToolCall',
      'webSearch', 'contextCompaction'],
  },
};

// --- Generating ---

// Run something with a Codex home of its own: no question asked here needs the user's, and Codex sets up its home before it
// answers even `--version`.
function withOwnHome(run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-home-'));
  return run({ windowsHide: true, env: { ...process.env, CODEX_HOME: home } })
    .finally(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* the OS will */ } });
}

// What a generation that ran out of time answers, told apart from one that failed: it says nothing about the version.
const TIMED_OUT = 'it took too long';

/** Write one version's schema into `dir`. Resolves to null, or to a line saying what went wrong. */
function generate(version, dir, { experimental = false, timeoutMs = GENERATE_TIMEOUT_MS } = {}) {
  const rest = ['app-server', 'generate-json-schema', ...(experimental ? ['--experimental'] : []), '--out'];
  if (version !== 'installed' && !/^\d+\.\d+\.\d+$/.test(version)) return Promise.resolve(`not a version: ${version}`);
  // npx is a `.cmd` on Windows, so it needs a shell, and the folder goes onto its command line inside quotes.
  if (version !== 'installed' && /["%^&|<>!`$]/.test(dir)) return Promise.resolve('the output folder may not contain any of " % ^ & | < > ! ` $');
  const { file, reason } = version === 'installed' ? resolveExecutable() : {};
  if (version === 'installed' && !file) return Promise.resolve(reason);
  return withOwnHome(home => new Promise((resolve) => {
    const options = { ...home, timeout: timeoutMs };
    const done = (err) => resolve(!err ? null : err.killed ? TIMED_OUT : String(err.message).split('\n')[0]);
    const child = file
      ? execFile(file, [...rest, dir], options, done)
      : execFile(`npx -y @openai/codex@${version} ${rest.join(' ')} "${dir}"`, { ...options, shell: true }, done);
    child.stdin?.end();
  }));
}

// --- Extracting ---

// A definition's name as the extract spells it. Codex nests the current protocol under `v2` beside the older one.
const nameOf = (ref) => ref.replace(/^#\/definitions\/(?:v2\/)?/, '');

// A schema without its prose and with the extract's names. Only schema keywords are dropped, never a PROPERTY that is
// called `title` or `description`.
function slim(schema) {
  if (Array.isArray(schema)) return schema.map(slim);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const key of Object.keys(schema).sort()) {
    if (key === 'description' || key === 'title' || key === 'default' || key === '$schema') continue;
    const value = schema[key];
    if (key === '$ref') out.$ref = nameOf(value);
    else if (key === 'properties') out.properties = Object.fromEntries(Object.keys(value).sort().map(p => [p, slim(value[p])]));
    else if (key === 'required') out.required = value.slice().sort();
    else if (value && typeof value === 'object' && key !== 'enum') out[key] = slim(value);
    else out[key] = value;
  }
  return out;
}

function readBundle(dir) {
  const { definitions } = JSON.parse(fs.readFileSync(path.join(dir, BUNDLE), 'utf8'));
  const { v2 = {}, ...top } = definitions;
  const defs = {};
  for (const [name, schema] of [...Object.entries(top), ...Object.entries(v2)]) {
    const s = slim(schema);
    if (defs[name] && JSON.stringify(defs[name]) !== JSON.stringify(s)) throw new Error(`two different definitions are called ${name}`);
    defs[name] = s;
  }
  return defs;
}

// method -> its params type (null when it takes none), from one of the four message unions.
function methodsOf(defs, union) {
  const out = {};
  for (const branch of (defs[union] && (defs[union].oneOf || defs[union].anyOf)) || []) {
    const method = branch.properties?.method?.enum?.[0];
    if (method) out[method] = branch.properties.params?.$ref || null;
  }
  return out;
}

function refsIn(schema, into = new Set()) {
  if (Array.isArray(schema)) schema.forEach(s => refsIn(s, into));
  else if (schema && typeof schema === 'object') {
    for (const [key, value] of Object.entries(schema)) {
      if (key === '$ref' && typeof value === 'string') into.add(value);
      else refsIn(value, into);
    }
  }
  return into;
}

const sorted = (obj) => Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
const responseOf = (params, defs) => {
  const name = params && params.replace(/Params$/, 'Response');
  return name && defs[name] ? name : null;
};

/** The extract of one version, from the folders its two schemas were generated into. */
function extract(version, plainDir, experimentalDir) {
  const plain = readBundle(plainDir);
  const defs = readBundle(experimentalDir);
  const unions = { requests: 'ClientRequest', clientNotifications: 'ClientNotification', serverRequests: 'ServerRequest', notifications: 'ServerNotification' };
  const out = { version };
  const queue = [...Object.keys(NEEDED.fields), ...Object.keys(NEEDED.values)];
  for (const [kind, union] of Object.entries(unions)) {
    const table = methodsOf(defs, union);
    // Every request of the SERVER's: the backend has to answer each, if only with an error, or Codex waits.
    const names = kind === 'serverRequests' ? Object.keys(table) : NEEDED[kind].filter(m => m in table);
    const answered = kind === 'requests' || kind === 'serverRequests';
    out[kind] = sorted(Object.fromEntries(names.map((m) => {
      const params = table[m];
      const response = answered ? responseOf(params, defs) : null;
      queue.push(params, response);
      return [m, answered ? { params, response } : { params }];
    })));
  }
  const definitions = {};
  while (queue.length) {
    const name = queue.pop();
    if (!name || definitions[name] || !defs[name]) continue;
    definitions[name] = defs[name];
    queue.push(...refsIn(defs[name]));
  }

  // The methods and fields the plain schema does not have. A branch of a union or a fixed value only the experimental one
  // has is not marked.
  const plainMethods = new Set(Object.values(unions).flatMap(u => Object.keys(methodsOf(plain, u))));
  const fields = [];
  for (const [name, def] of Object.entries(definitions)) {
    if (!plain[name]) continue;
    for (const field of Object.keys(def.properties || {})) {
      if (!(field in (plain[name].properties || {}))) fields.push(`${name}.${field}`);
    }
  }
  out.experimental = {
    methods: Object.keys(unions).flatMap(kind => Object.keys(out[kind])).filter(m => !plainMethods.has(m)).sort(),
    fields: fields.sort(),
  };
  out.definitions = sorted(definitions);
  return out;
}

// Every literal a definition allows, the tags of its branches included (`{ type: 'text', … }`).
function valuesOf(schema, into = new Set()) {
  if (Array.isArray(schema)) schema.forEach(s => valuesOf(s, into));
  else if (schema && typeof schema === 'object') {
    if (Array.isArray(schema.enum)) schema.enum.forEach(v => into.add(v));
    if (schema.properties?.type) valuesOf(schema.properties.type, into);
    for (const key of ['oneOf', 'anyOf', 'allOf']) if (schema[key]) valuesOf(schema[key], into);
  }
  return into;
}

/** What of `NEEDED` a version lacks, as lines to print. Empty when it has everything. */
function missingFrom(extracted) {
  const lines = [];
  for (const kind of ['requests', 'clientNotifications', 'serverRequests', 'notifications']) {
    for (const m of NEEDED[kind]) if (!(m in extracted[kind])) lines.push(`${kind}: ${m}`);
  }
  for (const [type, names] of Object.entries(NEEDED.fields)) {
    for (const f of names) if (!(f in (extracted.definitions[type]?.properties || {}))) lines.push(`field: ${type}.${f}`);
  }
  for (const [type, values] of Object.entries(NEEDED.values)) {
    const has = valuesOf(extracted.definitions[type]);
    for (const v of values) if (!has.has(v)) lines.push(`value: ${type} ${v}`);
  }
  // The marker (#734 E2) is a value of our own, so a list of fixed ones would not do.
  const source = extracted.definitions.ThreadSource || extracted.definitions.ThreadStartParams?.properties?.threadSource;
  if (!source || source.enum || ![].concat(source.type).includes('string')) lines.push('value: ThreadSource is not a free string');
  return lines;
}

/** What of `NEEDED` takes the experimental capability in this version. */
function experimentalNeeds(extracted) {
  const { methods, fields } = extracted.experimental;
  return [
    ...[...NEEDED.requests, ...NEEDED.serverRequests, ...NEEDED.notifications].filter(m => methods.includes(m)),
    ...Object.entries(NEEDED.fields).flatMap(([t, names]) => names.map(f => `${t}.${f}`)).filter(f => fields.includes(f)),
  ].sort();
}

/** Generate and extract one version. Resolves to `{ extracted }` or `{ error }`. `dir`, when given, keeps the schemas. */
async function extractVersion(version, dir, { timeoutMs } = {}) {
  const base = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-schema-'));
  const plain = path.join(base, `schema-${version}`);
  const experimental = path.join(base, `schema-${version}-experimental`);
  try {
    for (const [out, opts] of [[plain, { timeoutMs }], [experimental, { timeoutMs, experimental: true }]]) {
      if (fs.existsSync(path.join(out, BUNDLE))) continue;
      const error = await generate(version, out, opts);
      if (error) return { error };
    }
    return { extracted: extract(version, plain, experimental) };
  } finally {
    if (!dir) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* the OS will */ } }
  }
}

/** The version of the Codex the native backend would start, `[major, minor, patch]`, or null. */
function installedVersion() {
  const { file } = resolveExecutable();
  if (!file) return Promise.resolve(null);
  return withOwnHome(home => new Promise((resolve) => {
    const child = execFile(file, ['--version'], { ...home, timeout: 20000 }, (err, stdout) => resolve(err ? null : parseVersion(stdout)));
    child.stdin?.end();
  }));
}

const textOf = (extracted) => JSON.stringify(extracted, null, 1) + '\n';

async function main(args) {
  const outArg = args.find(a => a.startsWith('--out='));
  const versions = args.filter(a => !a.startsWith('--'));
  if (!versions.length || args.includes('--help') || versions.some(v => v !== 'installed' && !/^\d+\.\d+\.\d+$/.test(v))) {
    console.log('Usage: node scripts/extract-codex-app-server-schema.js [--out=<dir>] <version|installed>...');
    return args.includes('--help') ? 0 : 1;
  }
  const out = path.resolve(outArg ? outArg.slice('--out='.length) : path.join(__dirname, '..', 'test', 'fixtures', 'codex-app-server'));
  let failed = 0;
  for (const asked of versions) {
    const version = asked === 'installed' ? ((await installedVersion()) || []).join('.') : asked;
    const { extracted, error } = version ? await extractVersion(asked) : { error: 'Codex was not found.' };
    if (error) { console.error(`${asked}: ${error}`); failed = 1; continue; }
    fs.mkdirSync(out, { recursive: true });
    const text = textOf({ ...extracted, version });
    fs.writeFileSync(path.join(out, `${version}.json`), text);
    console.log(`${version}: ${Object.keys(extracted.definitions).length} definitions, ${Math.round(text.length / 1024)} kB`);
    for (const line of missingFrom(extracted)) console.log(`  missing ${line}`);
  }
  return failed;
}

module.exports = { NEEDED, TIMED_OUT, installedVersion, extractVersion, missingFrom, experimentalNeeds, textOf };

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
