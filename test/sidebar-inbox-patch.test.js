'use strict';
// A status edge patches the sidebar in place, or answers false for a full rebuild. The attention inbox is only compared, so a
// change of an entry's status has to answer false (#936), and an entry that is no session (the recap) must not.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'shell', 'sidebar.js'), 'utf8').replace(/\r\n/g, '\n');
const from = SOURCE.indexOf('const SESSION_STATUS_CLASSES');
const PATCH = SOURCE.slice(from, SOURCE.indexOf('\n}\n', from) + 3);

function patch({ inbox, items }) {
  const { document } = new JSDOM(`<div id="s">${inbox}<div class="session-item" data-session-id="a"></div></div>`).window;
  const status = { className: 'status-idle' };
  const context = {
    sidebarContent: document.getElementById('s'), showRunningOnly: false, cachedProjects: [],
    getSessionRuntimeState: () => ({}), getAllRenderableSessions: () => [], getSessionStatus: () => status,
    getAttentionInboxItems: () => items.map(([sessionId, className]) => ({ session: { sessionId }, status: { className } })),
    activePtyIds: new Set(), attentionSessions: new Set(), responseReadySessions: new Set(), sessionBusyState: new Map(),
    subagentActiveSessions: new Set(), sessionMap: new Map(),
  };
  return vm.runInNewContext(`${PATCH}\npatchSidebarStatuses()`, context) !== false;
}

const ready = '<button class="attention-inbox-item status-response-ready" data-session-id="a"></button>';
const recap = '<button class="attention-inbox-item attention-recap-item status-needs-attention"></button>';

test('an inbox that says the same is patched, one whose entry changed its status is rebuilt', () => {
  assert.equal(patch({ inbox: ready, items: [['a', 'status-response-ready']] }), true);
  assert.equal(patch({ inbox: ready, items: [['a', 'status-needs-attention']] }), false);
  assert.equal(patch({ inbox: ready, items: [] }), false);
});

test('the recap in the inbox does not force a rebuild on every edge', () => {
  assert.equal(patch({ inbox: recap, items: [] }), true);
  assert.equal(patch({ inbox: recap + ready, items: [['a', 'status-response-ready']] }), true);
});
