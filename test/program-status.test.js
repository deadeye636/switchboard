'use strict';
// OSC 7501 as a terminal's busy / idle / waiting (#936): src/app/terminal/program-status.js, and who declares it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createProgramStatus } = require('../src/app/terminal/program-status');
const backends = require('../src/backends');

const ST = '\x1b\\';
const say = (fields, end = ST) => `\x1b]7501;${fields}${end}`;
// What a reader delivers, in words. `settle` runs the clock past the wait at the end of a turn.
function reader(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const told = [];
  const r = createProgramStatus({ app: 'hermes' }, (c) => told.push(c));
  const take = () => told.splice(0).map((c) => (c.prompt_kind ? `${c.kind}:${c.prompt_kind}` : c.kind));
  return { told, status: r, read: (chunk, seen) => { r.read(chunk, seen); return take(); }, settle: (ms = 400) => { t.mock.timers.tick(ms); return take(); } };
}

test('a turn as Hermes 1.1.1 reported it: idle at the start says nothing, working and done are its edges', (t) => {
  const r = reader(t);
  assert.equal(r.status.reporting, false);
  assert.deepEqual(r.read(`banner${say('state=idle:app=hermes')}`), []);
  assert.deepEqual(r.settle(), []);
  assert.equal(r.status.reporting, true, 'the first report counts, whatever it says');
  assert.deepEqual(r.read(say('state=working:app=hermes')), ['busy']);
  assert.deepEqual(r.read(`text${say('state=working:app=hermes')}`), [], 'a repeated state is one edge');
  assert.deepEqual(r.read(say('state=done:app=hermes')), [], 'the end of a turn waits');
  assert.deepEqual(r.settle(), ['idle']);
  assert.deepEqual(r.read(say('state=idle:app=hermes')), []);
  assert.deepEqual(r.settle(), [], 'idle after done ends nothing more');
});

test('a prompt queued behind the turn: done, and working 197 ms later, is no end', (t) => {
  const r = reader(t);
  r.read(say('state=working:app=hermes'));
  assert.deepEqual(r.read(say('state=done:app=hermes')), []);
  assert.deepEqual(r.settle(197), []);
  assert.deepEqual(r.read(say('state=working:app=hermes')), ['busy']);
  assert.deepEqual(r.settle(), [], 'the first turn is not reported any more');
  r.read(say('state=done:app=hermes'));
  assert.deepEqual(r.settle(), ['idle'], 'the last one is');
});

test('a turn that ends in idle was cancelled by the user: told as an interrupt, not as finished', (t) => {
  const r = reader(t);
  r.read(say('state=idle:app=hermes') + say('state=working:app=hermes') + say('state=idle:app=hermes'));
  t.mock.timers.tick(400);
  assert.deepEqual(r.told.pop(), { kind: 'interrupted', by: 'user' });
});

test('an end that still waits is dropped when the process ends', (t) => {
  const r = reader(t);
  r.read(say('state=working:app=hermes') + say('state=done:app=hermes'));
  r.status.stop();
  assert.deepEqual(r.settle(), []);
});

test('a question is waiting, in the words the app has for it, and its text goes nowhere', (t) => {
  const r = reader(t);
  const command = Buffer.from('curl -H "Authorization: secret"').toString('base64');
  r.status.read(say('state=working:app=hermes') + say(`state=blocked:app=hermes:kind=permission:msg=${command}`) + say('state=working:app=hermes') + say('state=error:app=hermes'));
  t.mock.timers.tick(400);
  assert.ok(!JSON.stringify(r.told).includes(command));
  assert.deepEqual(r.settle(), ['busy', 'waiting:confirm', 'busy', 'idle']);
  assert.deepEqual(r.read(say('state=blocked:app=hermes:kind=auth') + say('state=blocked:app=hermes:kind=question')), ['waiting:input', 'waiting:custom']);
});

test('a question about the user\'s own command finishes no turn when it is answered', (t) => {
  const r = reader(t);
  assert.deepEqual(r.read(say('state=idle:app=hermes') + say('state=blocked:app=hermes:kind=question') + say('state=idle:app=hermes')), ['waiting:custom']);
  assert.deepEqual(r.settle(), []);
});

test('a turn the store had already seen is ended by the first report', (t) => {
  const r = reader(t);
  r.read(say('state=idle:app=hermes'), { busy: true });
  assert.deepEqual(r.settle(), ['idle']);
});

test('a report cut anywhere between two chunks is read once', (t) => {
  const whole = `a${say('state=working:app=hermes')}b${say('state=done:app=hermes', '\x07')}c`;
  const r0 = reader(t);
  assert.deepEqual([...[...whole].flatMap((c) => r0.read(c)), ...r0.settle()], ['busy', 'idle'], 'one character at a time');
  for (let at = 0; at <= whole.length; at++) {
    const told = [];
    const r = createProgramStatus({ app: 'hermes' }, (c) => told.push(c.kind));
    r.read(whole.slice(0, at)); r.read(whole.slice(at));
    t.mock.timers.tick(400);
    assert.deepEqual(told, ['busy', 'idle'], `cut at ${at}`);
  }
});

test('another program, a record inside the program, a query, a clear and a broken report say nothing', (t) => {
  const r = reader(t);
  for (const f of ['state=working:app=claude', 'state=working', 'state=working:app=hermes:id=job1', '?', 'state=clear', 'state=toString:app=hermes', '']) assert.deepEqual(r.read(say(f)), [], f);
  assert.equal(r.status.reporting, false);
  const unclosed = `\x1b]7501;state=working:app=hermes${'x'.repeat(5000)}`; // never closed: given up, not kept for ever
  const report = say('state=working:app=hermes');
  assert.deepEqual(r.read(unclosed + report.slice(0, 12)), []);
  assert.deepEqual(r.read(report.slice(12)), ['busy'], 'and it does not hide the one behind it');
});

test('every backend answers programStatus, and only Hermes, with a terminal, declares one', () => {
  for (const b of backends.list().filter((x) => !x.isProfile)) {
    assert.ok('programStatus' in b, `${b.id} says nothing about programStatus`);
    assert.deepEqual(b.programStatus, b.id === 'hermes' ? { app: 'hermes' } : null, b.id);
    if (b.transport) assert.equal(b.programStatus, null, `${b.id} has no terminal`);
  }
});

// node-pty is required when spawn.js loads, so the wiring is read as text: the report goes out as a binding's edge, and the
// store is asked only while there is none.
test('a report goes out through the binding\'s path, and the store is not asked beside it', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const spawn = read('src/app/terminal/spawn.js');
  assert.match(spawn, /_programStatus\.read\(data, \{ busy: ctx\.liveBusy\.get\(currentId\) === true \}\)/);
  assert.match(spawn, /session\.realSessionId \|\| openedAs;[\s\S]{0,250}ctx\.deliverBindSignal\(id, \{ \.\.\.change, settled: true \}\)/);
  assert.match(spawn, /_programStatus\.stop\(\)/);
  assert.match(spawn, /_noRecordNoticed && session\._programStatus\.reporting && ctx\.clearMissingStoreRecord\) ctx\.clearMissingStoreRecord\(currentId\)/);
  assert.match(spawn, /launchBackend\.programStatus && !launchBackend\.transport/);
  assert.match(read('src/watch/adopt.js'), /statesItself\(session\)\) continue;[\s\S]{0,60}let state;/);
});
