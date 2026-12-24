'use strict';
// #960: the pure half of a search hit: what its line on a row says, and which entry of a drawn transcript holds it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { SEARCH_HIT_QUERY_CHARS, searchHitLabel, searchHitParts, pickTurnEntry } = require('../src/renderer/lib/search-hit');
const { FTS_QUERY_MAX_CHARS } = require('../src/db/search-query-util');

test('the line says the turn, or why there is nothing to open', () => {
  const of = (hit) => { const { label, opens } = searchHitLabel(hit); return [label, opens]; };
  assert.deepEqual(of({ matchIn: 'text', turn: 12 }), ['Turn 12', true]);
  assert.deepEqual(of({ matchIn: 'text', turn: 0 }), ['Beginning', true]);
  assert.deepEqual(of({ matchIn: 'title', turn: null }), ['Found in the title', false]);
  assert.deepEqual(of({ matchIn: 'text', turn: 3, noTranscript: 'gone' }), ['Transcript is gone', false]);
  assert.deepEqual(of({ matchIn: 'text', turn: 3, noTranscript: 'none' }), ['No transcript to open', false]);
});

test('the excerpt is cut so that the hit stands near its beginning, and nothing of it is lost behind', () => {
  assert.equal(SEARCH_HIT_QUERY_CHARS, FTS_QUERY_MAX_CHARS);
  assert.deepEqual(searchHitParts('a Walrus sleeps', 'walrus'), { before: 'a ', match: 'Walrus', after: ' sleeps' });
  const long = searchHitParts(`…${'word '.repeat(20)}walrus and more`, 'walrus');
  assert.deepEqual(long, { before: '…word word word word ', match: 'walrus', after: ' and more' });
  assert.deepEqual(searchHitParts('two  spaces'.replace(/\s+/g, ' '), 'two  spaces').match, 'two spaces', 'the excerpt is on one line, the query need not be');
  assert.deepEqual(searchHitParts('a+b (c)', '+b (').match, '+b (', 'a query is no pattern');
  assert.deepEqual(searchHitParts('nothing here', 'walrus'), { before: 'nothing here', match: '', after: '' });
  assert.equal(searchHitParts('x'.repeat(60), 'x'.repeat(60)).match.length, 48, 'cut like the index cuts it');
});

const said = (role, text, at = null) => ({ user: role === 'user', text, at });
const passage = (hit, before = '', after = '') => ({ before, hit, after });
const facts = (at, opening, repeat = null) => ({ at, opening, repeat });
const at = (entries, place) => { const p = pickTurnEntry(entries.map((m, index) => ({ index, ...m })), { side: 'assistant', next: null, ...place }); return p && p.index; };

test('the turn is found by its time, and the entry by the passage inside that turn', () => {
  const t = [
    said('user', 'go', 't1'), said('assistant', 'the walrus sleeps', 't2'),
    said('user', 'go', 't3'), said('assistant', 'looking', 't4'), said('assistant', 'the\nwalrus  sleeps', 't5'),
    said('user', 'go', 't6'), said('assistant', 'the walrus sleeps', 't7'),
  ];
  const p = passage('walrus', 'the ', ' sleeps');
  assert.equal(at(t, { turn: 1, ...facts('t1', 'go'), passage: p, next: facts('t3', 'go') }), 1);
  assert.equal(at(t, { turn: 2, ...facts('t3', 'go'), passage: p, next: facts('t6', 'go') }), 4);
  assert.equal(at(t, { turn: 3, ...facts('t6', 'go'), passage: p }), 6);
  assert.equal(at(t, { turn: 2, ...facts('t3', 'go'), side: 'user', passage: passage('go'), next: facts('t6', 'go') }), 2, 'the prompt itself');
  assert.equal(at(t, { turn: 2, ...facts('t3', 'go'), passage: passage('heron'), next: facts('t6', 'go') }), 2, 'not in the turn: its prompt');
  assert.equal(at(t.slice(0, 4).concat(t.slice(5)), { turn: 2, ...facts('t3', 'go'), passage: p, next: facts('t6', 'go') }), 2, 'and never the next turn\'s');
  assert.equal(at(t.slice(0, 4).concat(t.slice(5)), { turn: 2, ...facts('t3', 'go'), passage: p, next: facts('t9', 'other') }), 2, 'also when that one is not found');
});

test('two lines of one time: the one that begins like the prompt', () => {
  const t = [said('user', 'a note', 't1'), said('user', 'walrus?', 't1'), said('assistant', 'walrus', 't2')];
  assert.equal(at(t, { turn: 1, ...facts('t1', 'walrus?'), side: 'user', passage: passage('walrus') }), 1);
  assert.equal(at([said('user', 'a summary in front. walrus?', 't1')], { turn: 1, ...facts('t1', 'walrus?'), side: 'user', passage: passage('walrus') }), 0);
});

test('without a time the prompts that begin alike are counted', () => {
  const t = [said('user', 'go on'), said('assistant', 'one walrus'), said('user', 'go on'), said('assistant', 'one walrus'), said('user', 'stop')];
  assert.equal(at(t, { turn: 2, ...facts(null, 'go on', 1), passage: passage('walrus', 'one '), next: facts(null, 'stop', 0) }), 3);
  assert.equal(at(t, { turn: 1, ...facts(null, 'go on', 0), passage: passage('walrus', 'one '), next: facts(null, 'go on', 1) }), 1);
});

test('a known time that nothing drawn has is no turn, however well the words fit', () => {
  const t = [said('user', 'go', 't1'), said('user', 'once', 't2'), said('assistant', 'once a walrus', 't3')];
  assert.equal(at(t, { turn: 5, ...facts('t9', 'once'), side: 'user', passage: passage('once') }), null);
  assert.equal(at(t, { turn: 5, ...facts('t9', 'once'), passage: passage('walrus') }), null);
  assert.equal(at([], { turn: 1, ...facts('t9', 'go'), passage: passage('go') }), null);
});

test('a passage across the border of two messages is found in the one that holds the hit', () => {
  const t = [said('user', 'q', 't1'), said('assistant', 'yes, walrus, but later', 't2'), said('assistant', 'walrus is the answer', 't3'), said('assistant', 'good', 't4')];
  assert.equal(at(t, { turn: 1, ...facts('t1', 'q'), passage: passage('walrus', 'so I said\n\n', ' is the answer\n\ngood') }), 2, 'not the first one with the word');
  const far = `${'a '.repeat(50)}walrus${' b'.repeat(50)}`;
  assert.equal(at([t[0], t[1], said('assistant', far, 't3')], { turn: 1, ...facts('t1', 'q'), passage: passage('walrus', `other ${'a '.repeat(50)}`, `${' b'.repeat(50)} other`) }), 2, 'a shorter passage');
});

test('turn 0 is what stands in front of the first prompt', () => {
  const t = [said('assistant', 'hello', 't0'), said('assistant', 'a walrus', 't1'), said('user', 'q', 't2'), said('assistant', 'a heron', 't3')];
  assert.equal(at(t, { turn: 0, ...facts('t0', ''), passage: passage('walrus'), next: facts('t2', 'q') }), 1);
  assert.equal(at(t, { turn: 0, ...facts('t0', ''), passage: passage('heron'), next: facts('t2', 'q') }), 0);
  assert.equal(at(t, { turn: 0, ...facts('t0', ''), passage: passage('walrus') }), 1, 'a session without a prompt');
  assert.equal(at(t.slice(2), { turn: 0, ...facts('t0', ''), passage: passage('walrus'), next: facts('t2', 'q') }), null, 'nothing drawn in front of turn 1');
  assert.equal(at(t.slice(3), { turn: 0, ...facts('t0', ''), passage: passage('heron'), next: facts('t2', 'q') }), null, 'nor turn 1 itself');
});
