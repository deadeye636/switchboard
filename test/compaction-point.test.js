'use strict';
// #957: where the CLI compacts by itself. The fill keeps the model's full window as its base in every kind of session, and the
// point is an addition beside it. The CLI's figures are the ones measured on 2.1.357.
const test = require('node:test');
const assert = require('node:assert/strict');

const { compactionPoint } = require('../src/backends/claude/model-windows');
const protocol = require('../src/backends/claude-native/rpc-protocol');
const { createContextWindowResolver } = require('../src/index/context-window');
const { getSessionHealth, contextRoomPercent } = require('../src/renderer/session/session-health');
const { contextFillNote, contextFillLabel } = require('../src/renderer/session/session-card-details');
const sidebar = require('../src/renderer/session/session-sidebar');
const backends = require('../src/backends');

test('the option decides the point: 33k before the size or the window, whichever is smaller, and nothing without a size', () => {
  const at = (autocompact, windowTokens = 1000000) => compactionPoint({ launchOptions: { autocompact }, windowTokens });
  assert.equal(at('100k'), 67000);
  assert.equal(at('150000'), 117000);
  assert.equal(at('200'), 167000);
  assert.equal(at('1m'), 967000);
  assert.equal(at('500k', 200000), 167000, 'larger than the window');
  for (const none of ['auto', '', undefined, 'lots', '20k']) assert.equal(at(none), null, String(none));
  assert.equal(compactionPoint({ launchOptions: { autocompact: '200k' } }), null, 'no window');
});

const usage = (data) => protocol.contextFromResponse({ success: true, data: { model: 'claude-haiku-5-5', totalTokens: 38431, isAutoCompactEnabled: true, ...data } });

test('the pipe answer: maxTokens is the compaction size, and the fill is measured against the model\'s window', () => {
  const pick = (c) => [c.percent, c.window, c.compactAtTokens];
  assert.deepEqual(pick(usage({ maxTokens: 200000, percentage: 19, autocompactSource: 'settings', autoCompactThreshold: 167000 })), [4, 1000000, 167000]);
  const before = pick(usage({ maxTokens: 1000000, percentage: 4, autocompactSource: 'model-default', autoWindowAhead: 400000, autoCompactThreshold: 967000 }));
  const after = pick(usage({ maxTokens: 400000, percentage: 10, autocompactSource: 'experiment', autoWindow: 400000, autoCompactThreshold: 367000 }));
  assert.deepEqual(before, [4, 1000000, 367000]);
  assert.deepEqual(after, before, 'the first turn moves neither');
  assert.deepEqual(pick(usage({ model: 'claude-haiku-4-5', maxTokens: 200000, autocompactSource: 'auto', autoCompactThreshold: 167000 })), [19, 200000, 167000]);
  assert.deepEqual(pick(usage({ model: 'claude-new-9', maxTokens: 200000, autocompactSource: 'auto', autoCompactThreshold: 167000 })), [19, 200000, 167000],
    'no size in force: the CLI\'s figure is the window, also for a model the table does not know');
  assert.deepEqual(pick(usage({ model: 'other-model', maxTokens: 128000, autocompactSource: 'settings', autoCompactThreshold: 95000 })), [30, 128000, 95000]);
  assert.equal(usage({ maxTokens: 1000000, autocompactSource: 'model-default', autoCompactThreshold: 967000, isAutoCompactEnabled: false }).compactAtTokens, undefined);
});

test('the breakdown adds up to the window: free until the compaction, the rest past it', () => {
  const { breakdown, window } = usage({ maxTokens: 200000, autocompactSource: 'settings', autoCompactThreshold: 167000, categories: [
    { id: 'messages', name: 'Messages', tokens: 38431, kind: 'used' }, { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 33000, kind: 'buffer' },
    { id: 'free_space', name: 'Free space', tokens: 128569, kind: 'free' }, { id: 'x', name: 'Deferred', tokens: 500, kind: 'deferred' }] });
  assert.deepEqual(breakdown.categories.map((c) => [c.label, c.tokens]),
    [['Messages', 38431], ['Past the compaction point', 833000], ['Free space', 128569], ['Deferred', 500]]);
  assert.equal(38431 + 833000 + 128569, window);
});

test('more used than the window holds, after a switch to a smaller model: no row goes below zero', () => {
  const c = usage({ model: 'claude-haiku-4-5', totalTokens: 500000, maxTokens: 200000, autocompactSource: 'auto', autoCompactThreshold: 167000,
    categories: [{ id: 'messages', name: 'Messages', tokens: 500000, kind: 'used' }, { id: 'free_space', name: 'Free space', tokens: 0, kind: 'free' }] });
  assert.deepEqual([c.percent, c.window], [250, 200000]);
  assert.deepEqual(c.breakdown.categories.map((x) => [x.kind, x.tokens]), [['used', 500000], ['buffer', 0], ['free', 0]]);
});

test('a running session is asked with the options it was started with, any other with the stored ones', () => {
  const backend = { ...backends.get('claude'), contextWindow: () => ({ windowTokens: 1000000 }) };
  const settings = (key) => (key === 'global' ? { backendDefaults: { claude: { autocompact: '200k' } } } : null);
  const launched = { running: { autocompact: '500k' }, plain: {} };
  const r = createContextWindowResolver(settings, { launchedOptionsOf: (id) => launched[id] || null });
  const at = (sessionId) => r.windowOf({ sessionId, lastModel: 'claude-opus-5' }, backend).compactAtTokens;
  assert.equal(at('stopped'), 167000);
  assert.equal(at('running'), 467000);
  assert.equal(at('plain'), undefined, 'started without a size, whatever is stored now');
});

test('a pipe session\'s own answer wins over the option', () => {
  const r = createContextWindowResolver(() => null, { liveWindowOf: () => ({ windowTokens: 1000000, compactAtTokens: 367000 }), launchedOptionsOf: () => ({ autocompact: '200k' }) });
  assert.equal(r.windowOf({ sessionId: 'a' }, backends.get('claude')).compactAtTokens, 367000);
});

test('the handoff recommendation follows the compaction point, the shown fill the window', () => {
  const session = (usedTokens, over) => ({ contextFill: { usedTokens, windowTokens: 1000000, percent: Math.round(usedTokens / 10000), compactAtTokens: 367000, ...over } });
  assert.equal(contextRoomPercent(session(300000).contextFill), 82);
  const health = getSessionHealth(session(300000));
  assert.equal(health.state, 'handoff-recommended');
  assert.equal(health.reasons[0].label, '30 % of the context window used (compacts at 367K, 37 % of the window)');
  assert.equal(getSessionHealth(session(280000)).state, 'healthy');
  assert.equal(getSessionHealth(session(300000, { compactAtTokens: undefined })).state, 'healthy', 'unknown: the window as before');
  assert.equal(getSessionHealth(session(300000, { compacted: true })).state, 'healthy');
  assert.equal(contextFillLabel(session(300000)), '30 % context');
  assert.equal(contextFillNote(session(300000)), 'The CLI compacts at about 367K tokens, 37 % of the window.');
  assert.equal(contextFillNote(session(300000, { compactAtTokens: undefined })), '');
});

test('the session sidebar names the point and marks it on the bar', () => {
  const figures = sidebar.sidebarContextFigures(null, { percent: 30, usedTokens: 300000, windowTokens: 1000000, compactAtTokens: 367000 }, 'm');
  assert.equal(sidebar.sidebarCompactionPlace(figures), 36.7);
  assert.equal(sidebar.sidebarCompactionNote(figures), `Compacts at about ${(367000).toLocaleString()} tokens (37 %)`);
  assert.match(sidebar.contextHeadBarHtml(figures, null), /data-kind="buffer" style="width:63\.3%"/);
  const unknown = sidebar.sidebarContextFigures({ percent: 30, tokens: 3, window: 10 }, null, '');
  assert.equal(sidebar.sidebarCompactionPlace(unknown), null);
  assert.equal(sidebar.sidebarCompactionNote(unknown), '');
});

test('every backend answers where it compacts, and only the Claude family can', () => {
  for (const b of backends.list().filter((x) => !x.isProfile)) {
    const answer = b.compactionPoint({ launchOptions: { autocompact: '200k' }, windowTokens: 1000000 });
    assert.equal(answer, /^claude/.test(b.id) ? 167000 : null, b.id);
  }
});
