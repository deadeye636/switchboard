'use strict';
// #918 T5: the `project` argument of the discovery tools and the new listProjects tool (spec 51).
const test = require('node:test');
const assert = require('node:assert/strict');
const { DISCOVERY_TOOLS, run } = require('../src/servers/discovery-tools');

const byName = Object.fromEntries(DISCOVERY_TOOLS.map((t) => [t.name, t]));

test('every reading tool takes an optional string project, and its arguments are the documented ones', () => {
  for (const n of ['listSessions', 'searchSessions', 'readSession', 'listHandoffs', 'readHandoff']) {
    const props = byName[n].inputSchema.properties;
    assert.equal(props.project.type, 'string');
    assert.ok(!(byName[n].inputSchema.required || []).includes('project'));
  }
  assert.deepEqual(byName.readSession.inputSchema.required, ['sessionId']);
  assert.deepEqual(byName.readHandoff.inputSchema.required, ['id']);
  assert.deepEqual(Object.keys(byName.listSessions.inputSchema.properties), ['limit', 'backend', 'since', 'until', 'title', 'project']);
  assert.deepEqual(Object.keys(byName.searchSessions.inputSchema.properties), ['query', 'limit', 'backend', 'since', 'until', 'project']);
  assert.deepEqual(byName.searchSessions.inputSchema.required, ['query']);
  assert.deepEqual(Object.keys(byName.readSession.inputSchema.properties), ['sessionId', 'turns', 'roles', 'maxCharsPerTurn', 'project']);
  assert.deepEqual(Object.keys(byName.listHandoffs.inputSchema.properties), ['limit', 'project']);
  assert.deepEqual(Object.keys(byName.readHandoff.inputSchema.properties), ['id', 'offset', 'maxChars', 'project']);
  assert.deepEqual(byName.listProjects.inputSchema, { type: 'object', properties: {} });
});

test('an omitted project reaches the reader with the call object of before', async () => {
  const seen = [];
  const reader = { listSessions: async (c) => { seen.push(c); return { ok: true }; } };
  await run('listSessions', { limit: 3 }, { reader });
  assert.deepEqual(seen, [{ limit: 3 }]);
  await run('listSessions', { limit: 3, project: 'x' }, { reader });
  assert.deepEqual(seen[1], { limit: 3, project: 'x' });
});

test('a project that is not a string is a shape error, and a reader refusal comes back as the isError sentence', async () => {
  const reader = { listSessions: async () => ({ ok: false, error: 'No access to that project.' }) };
  const bad = await run('listSessions', { project: 7 }, { reader });
  assert.equal(bad.isError, true);
  const refused = await run('listSessions', { project: 'p' }, { reader });
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, 'No access to that project.');
});

test('listProjects runs through the reader and answers the rows as JSON', async () => {
  const reader = { listProjects: async () => ({ ok: true, projects: [{ name: 'Mine', self: true, access: ['read', 'start'] }] }) };
  const res = await run('listProjects', {}, { reader });
  assert.deepEqual(JSON.parse(res.content[0].text), { projects: [{ name: 'Mine', self: true, access: ['read', 'start'] }] });
});
