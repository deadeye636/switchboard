'use strict';
// #893: where the session sidebar's state applies — each session, each project, all sessions — and a session that keeps
// its own. jsdom, with the real sidebar loaded as the page loads it (test/helpers/session-sidebar-dom.js).
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');

const { sessionSidebarScopeOf } = require('../src/renderer/lib/sidebar-groups');
const { sidebarStateOf, sidebarKeepsOwn, withSidebarState, patchSidebarState, rekeySidebarState, SESSION_SIDEBAR_KEEP } = require('../src/renderer/session/session-sidebar');
const { setupSessionSidebar, closeSessionSidebarWindows } = require('./helpers/session-sidebar-dom');

const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };
after(closeSessionSidebarWindows);

// s1 and s2 in /p, s3 in /q; s1 mounted open by the helper, the other two closed.
async function setup(settings) {
  const h = setupSessionSidebar({ openGroups: ['tasks'] });
  h.run('function settingsOwnerPath(p) { return p.split("/.worktrees/")[0]; }');
  for (const [id, project] of [['s2', '/p/.worktrees/w'], ['s3', '/q']]) {
    const el = h.w.document.createElement('div');
    el.className = 'terminal-container visible';
    h.w.document.body.appendChild(el);
    h.ctx.__e = { element: el, session: { sessionId: id, projectPath: project } };
    h.run(`openSessions.set('${id}', __e); sessionSidebarMount(__e);`);
  }
  h.set = async (patch) => { h.ctx.__s = patch; h.run('Object.assign(appGlobalSettings, __s); sessionSidebarSharedChanged();'); await flush(); };
  h.open = () => ['s1', 's2', 's3'].filter((id) => h.run(`sessionSidebarIsOpen('${id}')`));
  h.toggle = async (id) => { h.run(`sessionSidebarToggle('${id}')`); await flush(); };
  h.keep = async (id, on) => { h.run(`sessionSidebarSetKeepsOwn('${id}', ${on})`); await flush(); };
  h.rows = () => JSON.parse(h.w.localStorage.getItem('sessionSidebar'));
  await flush(); // a group drawn open reports itself once
  if (settings) await h.set(settings);
  return h;
}

test('the scope: an unknown value is the default, the switch it replaced means global', () => {
  assert.equal(sessionSidebarScopeOf(null), 'session');
  assert.equal(sessionSidebarScopeOf({ sessionSidebarScope: 'nope' }), 'session');
  assert.equal(sessionSidebarScopeOf({ sessionSidebarShared: true }), 'global');
  assert.equal(sessionSidebarScopeOf({ sessionSidebarShared: true, sessionSidebarScope: 'session' }), 'session', 'the scope wins once it is set');
  assert.equal(sessionSidebarScopeOf({ sessionSidebarScope: 'project' }), 'project');
});

test('a session that keeps its own: the mark survives a change, a re-key and the cap', () => {
  let map = patchSidebarState({}, 'a', { open: true, own: true }, false, 1);
  map = patchSidebarState(map, 'a', { width: 300 }, false, 1);
  assert.equal(sidebarKeepsOwn(map, 'a'), true);
  assert.equal(sidebarKeepsOwn(rekeySidebarState({ ...map, b: { open: false } }, 'a', 'b'), 'b'), true);
  for (let i = 0; i < SESSION_SIDEBAR_KEEP + 5; i++) map = withSidebarState(map, `x${i}`, sidebarStateOf({}, 'x'), 100 + i);
  assert.equal(sidebarKeepsOwn(map, 'a'), true);
  assert.equal(Object.keys(map).length, SESSION_SIDEBAR_KEEP + 1);
  assert.equal(sidebarKeepsOwn(patchSidebarState(map, 'a', { own: false }, false, 1), 'a'), false);
});

test('each session: a change stays in its session', async () => {
  const h = await setup();
  await h.toggle('s3');
  assert.deepEqual(h.open(), ['s1', 's3']);
  assert.deepEqual(h.calls.merged, []);
});

test('all sessions: starts from the active one, moves together, and gives the own states back', async () => {
  const h = await setup({ sessionSidebarScope: 'global', sessionSidebarSharedState: null });
  assert.deepEqual(h.open(), ['s1', 's2', 's3']);
  assert.deepEqual(h.calls.merged, [['global', { sessionSidebarSharedState: { open: true, width: 280, groups: ['tasks'] } }]]);
  await h.toggle('s3');
  assert.deepEqual(h.open(), []);
  await h.set({ sessionSidebarScope: 'session' });
  assert.deepEqual(h.open(), ['s1']);
});

test('each project: a worktree follows its project, another project does not', async () => {
  const h = await setup({ sessionSidebarScope: 'project', sessionSidebarSharedState: null });
  assert.deepEqual(h.open(), ['s1', 's2', 's3'], 'a project with no state of its own starts from the same');
  assert.ok(h.calls.merged.some(([k]) => k === 'sessionSidebarState:/p'), 'the active session\'s project has its row');
  await h.toggle('s2');
  assert.deepEqual(h.open(), ['s3']);
  assert.equal(h.calls.merged.at(-1)[0], 'sessionSidebarState:/p');
  assert.equal(h.calls.merged.at(-1)[1].open, false);
  await h.toggle('s3');
  assert.deepEqual(h.open(), []);
  assert.equal(h.calls.merged.at(-1)[0], 'sessionSidebarState:/q');
  await h.set({ sessionSidebarScope: 'session' });
  assert.deepEqual(h.open(), ['s1'], 'the own rows were not touched');
});

for (const delay of [0, 10]) {
  test(`each project: switching to it keeps a row another project already has (read takes ${delay} ms)`, async () => {
    const h = await setup();
    const row = { open: false, width: 400, groups: [] };
    h.w.api.getSetting = (k) => new Promise((r) => setTimeout(() => r(k === 'sessionSidebarState:/q' ? row : undefined), delay));
    await h.set({ sessionSidebarScope: 'project', sessionSidebarSharedState: null });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(h.open(), ['s1', 's2']);
    assert.ok(!h.calls.merged.some(([k]) => k === 'sessionSidebarState:/q'));
  });
}

test('each project: drawing a sidebar writes nothing', async () => {
  const h = await setup({ sessionSidebarScope: 'project', sessionSidebarSharedState: { open: true, width: 300, groups: ['tasks', 'context'] } });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(h.open(), ['s1', 's2', 's3']);
  assert.deepEqual(h.calls.merged, []);
});

test('each project: another window\'s change arrives, and one this window overtook does not', async () => {
  const h = await setup({ sessionSidebarScope: 'project', sessionSidebarSharedState: null });
  const row = { open: false, width: 400, groups: [] };
  h.w.api.getSetting = (k) => Promise.resolve(k === 'sessionSidebarState:/q' ? row : undefined);
  await h.set({});
  assert.ok(!h.open().includes('s3'));
  let answer;
  h.w.api.getSetting = (k) => (k === 'sessionSidebarState:/q' ? new Promise((r) => { answer = () => r(row); }) : Promise.resolve(undefined));
  await h.set({});
  await h.toggle('s3');
  answer();
  await flush();
  assert.ok(h.open().includes('s3'), 'the older row did not close it again');
});

test('each project: the first session of a project mounts with the project\'s row', async () => {
  const h = await setup({ sessionSidebarScope: 'project', sessionSidebarSharedState: { open: false, width: 280, groups: [] } });
  h.w.api.getSetting = (k) => Promise.resolve(k === 'sessionSidebarState:/r' ? { open: true, width: 333, groups: ['context'] } : undefined);
  const el = h.w.document.createElement('div');
  el.className = 'terminal-container visible';
  h.w.document.body.appendChild(el);
  h.ctx.__e = { element: el, session: { sessionId: 's4', projectPath: '/r' } };
  h.run('sessionSidebarMount(__e); openSessions.set("s4", __e);');
  await flush();
  assert.equal(h.run('sessionSidebarIsOpen("s4")'), true);
  assert.equal(h.run('__e.sidebarWidth'), 333);
  assert.equal(h.run('sessionSidebarIsOpen("s3")'), false);
});

for (const scope of ['global', 'project']) {
  test(`a session that keeps its own leaves the ${scope} state and follows it again once released`, async () => {
    const h = await setup({ sessionSidebarScope: scope, sessionSidebarSharedState: null });
    await h.keep('s2', true);
    assert.deepEqual(h.open(), ['s1', 's2', 's3'], 'nothing moves when it is kept');
    await h.toggle('s1');
    assert.ok(h.open().includes('s2') && !h.open().includes('s1'));
    const writes = h.calls.merged.length;
    await h.toggle('s2');
    await h.toggle('s2');
    assert.equal(h.calls.merged.length, writes, 'its own changes reach nobody');
    assert.equal(h.rows().s2.own, true);
    await h.keep('s2', false);
    assert.ok(!h.open().includes('s2'));
  });
}

test('changing between the two shared scopes starts from what the active session shows, also while it is closed', async () => {
  const h = await setup({ sessionSidebarScope: 'global', sessionSidebarSharedState: { open: false, width: 400, groups: ['handoffs'] } });
  await h.set({ sessionSidebarScope: 'project', sessionSidebarSharedState: null });
  assert.deepEqual(h.calls.merged.find(([k]) => k === 'sessionSidebarState:/p')[1], { open: false, width: 400, groups: ['handoffs'] });
});

test('a detached window starts no state of its own', async () => {
  const h = await setup();
  h.w.isDetachedWindow = () => true;
  await h.set({ sessionSidebarScope: 'global', sessionSidebarSharedState: null });
  assert.deepEqual(h.calls.merged, []);
});

test('the right-click list offers it only where there is a shared state to leave', async () => {
  const h = await setup();
  const pop = () => { h.rightClick(h.root().querySelector('.ssb-head')); return h.pop().querySelector('[data-keep-own]'); };
  assert.equal(pop(), null);
  await h.set({ sessionSidebarScope: 'global', sessionSidebarSharedState: null });
  assert.equal(pop().getAttribute('aria-checked'), 'false');
  pop().click();
  assert.equal(h.run('sessionSidebarKeepsOwn("s1")'), true);
  assert.equal(pop().getAttribute('aria-checked'), 'true');
});
