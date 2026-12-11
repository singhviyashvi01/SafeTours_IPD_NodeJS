'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('./ladderCore');
const { pinProblem, makeRecord, classifyPin } = require('./pinLogic');
const { buildSosSms } = require('./sosMessage');

const T = Date.UTC(2026, 9, 6, 6, 0, 0);
const MIN = 60000;
const HOME = { lat: 19.076, lng: 72.8777 };
const DEST = { lat: 19.096, lng: 72.8777 }; // about 2.2 km north
const north = (m) => ({ lat: HOME.lat + m / 111320, lng: HOME.lng });
const fix = (at, metres = 0, extra = {}) => ({ ts: T + at, accuracy: 10, ...north(metres), ...extra });
const journey = (destination = DEST) => core.startJourney(core.initialState(), { id: 'j1', destination });

/** Observes a standing user in `level`, then ticks at `at`. */
function stoppedAt(at, level) {
  let s = core.observe(journey(), fix(0), level);
  s = core.observe(s, fix(30000, 5), level);
  return core.tick(s, T + at);
}
const kinds = (out) => out.actions.map((a) => a.kind);

test('the timers are the ones in the plan', () => {
  const offsets = (level) => core.plan(0, level).map((s) => `${s.kind}@${s.at / 1000}`);
  assert.deepEqual(offsets('GREEN'), ['prompt@0', 'prompt@180', 'prompt@360', 'alarm@540', 'send@600']);
  assert.deepEqual(offsets('YELLOW'), ['prompt@0', 'prompt@120', 'prompt@240', 'alarm@360', 'send@420']);
  assert.deepEqual(offsets('ORANGE'), ['prompt@0', 'prompt@60', 'alarm@120', 'send@150']);
  assert.deepEqual(offsets('RED'), ['prompt@0', 'send@30']);
});

test('the zone sets how long a stop may last', () => {
  for (const [level, minutes] of [['GREEN', 15], ['YELLOW', 10], ['ORANGE', 5], ['RED', 2]]) {
    assert.deepEqual(kinds(stoppedAt(minutes * MIN - 1000, level)), [], level);
    assert.deepEqual(kinds(stoppedAt(minutes * MIN, level)), ['start', 'prompt'], level);
  }
  assert.equal(stoppedAt(10 * MIN, null).actions.length, 2); // no data: the Yellow timing
});

test('no journey, no stop prompts', () => {
  const s = core.observe(core.initialState(), fix(0), 'RED');
  assert.deepEqual(kinds(core.tick(s, T + 60 * MIN)), []);
});

test('one GPS jump neither restarts the clock nor moves the user; two readings away do', () => {
  let s = core.observe(journey(), fix(0), 'RED');
  s = core.observe(s, fix(15000, 300), 'RED');
  assert.equal(s.stop.since, T);
  s = core.observe(s, fix(30000, 3), 'RED');
  assert.equal(s.stop.outliers, 0);
  s = core.observe(s, fix(45000, 100), 'RED');
  s = core.observe(s, fix(60000, 200), 'RED');
  assert.equal(s.stop.since, T + 60000);
});

test('the same fix delivered twice counts once', () => {
  let s = core.observe(journey(), fix(0), 'RED');
  s = core.observe(s, fix(15000, 300), 'RED');
  s = core.observe(s, fix(15200, 300), 'RED');
  assert.equal(s.stop.outliers, 1);
  assert.equal(s.stop.since, T);
});

test('an unanswered prompt ends in one SOS, and no new ladder starts while still there', () => {
  let out = stoppedAt(2 * MIN, 'RED');
  const state = { ...out.state, active: { ...out.state.active, scheduled: true } };
  out = core.tick(state, T + 2 * MIN + 30000);
  assert.deepEqual(kinds(out), ['send']);
  assert.deepEqual(kinds(core.tick(out.state, T + 60 * MIN)), []);
});

test('if the prompts never reached the system, a late wake-up starts again instead of sending', () => {
  const started = stoppedAt(10 * MIN, 'YELLOW').state; // scheduled: false
  const late = core.tick(started, T + 40 * MIN);
  assert.deepEqual(kinds(late), ['prompt']);
  assert.equal(late.state.active.startedAt, T + 40 * MIN);
});

test('"I\'m safe" at the same place doubles the wait; "staying" silences it', () => {
  const started = stoppedAt(2 * MIN, 'RED').state;
  const safe = core.answer(started, T + 3 * MIN);
  assert.deepEqual(kinds(core.tick(safe, T + 6 * MIN)), []);
  assert.deepEqual(kinds(core.tick(safe, T + 7 * MIN)), ['start', 'prompt']);
  const staying = core.answer(started, T + 3 * MIN, { snoozeMinutes: 60 });
  assert.deepEqual(kinds(core.tick(staying, T + 40 * MIN)), []);
});

test('getting closer to the destination ends a prompt; moving away does not; Red never does', () => {
  const run = (level, metres) => {
    let s = stoppedAt(core.rungFor(level).stopMinutes * MIN, level).state;
    s = core.observe(s, fix(20 * MIN, metres), level);
    return core.observe(s, fix(20 * MIN + 15000, metres * 1.2), level).active;
  };
  assert.equal(run('YELLOW', 200), null);
  assert.ok(run('YELLOW', -200), 'away from the destination');
  assert.ok(run('RED', 200));
});

test('no stop prompt at the destination', () => {
  const s = core.observe(journey(north(50)), fix(0), 'RED');
  assert.deepEqual(kinds(core.tick(s, T + 60 * MIN)), []);
});

test('an unanswered server check sends from the phone just after its deadline, once', () => {
  const s = core.adoptCheck(core.initialState(), { id: 'c1', secondsLeft: 60, riskLevel: 'ORANGE' }, T);
  assert.deepEqual(kinds(core.tick(s, T + 60000)), []);
  const out = core.tick(s, T + 65000);
  assert.deepEqual(out.actions.map((a) => [a.kind, a.source, a.level]), [['send', 'check', 'ORANGE']]);
  assert.equal(core.adoptCheck(out.state, { id: 'c1', secondsLeft: 0 }, T + 70000).active, null);
});

test('an answered check is never adopted again', () => {
  const s = core.adoptCheck(core.initialState(), { id: 'c1', secondsLeft: 60 }, T);
  const safe = core.answer(s, T + 5000);
  assert.equal(core.adoptCheck(safe, { id: 'c1', secondsLeft: 40 }, T + 20000).active, null);
  assert.deepEqual(kinds(core.tick(safe, T + 10 * MIN)), []);
});

test('the emergency number is texted only for an unanswered SOS of a user who opted in', () => {
  const on = { emergencyTextEnabled: true, emergencyNumber: '9000000000', emergencyRedOnly: false };
  const ask = (source, level, settings = on) => core.emergencyRecipient({ source, level }, settings);
  assert.equal(ask('no_response', 'GREEN'), '9000000000');
  assert.equal(ask('manual', 'RED'), null);
  assert.equal(ask('duress', 'RED'), null);
  assert.equal(ask('no_response', 'RED', { ...on, emergencyTextEnabled: false }), null);
  assert.equal(ask('no_response', 'RED', { ...on, emergencyNumber: '' }), null);
  assert.equal(ask('no_response', 'ORANGE', { ...on, emergencyRedOnly: true }), null);
});

test('PINs: rules, and each is recognised', async () => {
  const hash = async (s) => `h(${s})`;
  assert.ok(pinProblem('1234', '1234'));
  assert.ok(pinProblem('1234', '12345'));
  assert.ok(pinProblem('12', '5678'));
  assert.equal(pinProblem('1234', '5678'), null);
  const record = await makeRecord('1234', '5678', 'salt', hash);
  assert.equal(await classifyPin('1234', record, hash), 'safe');
  assert.equal(await classifyPin('5678', record, hash), 'duress');
  assert.equal(await classifyPin('0000', record, hash), null);
});

test('the note survives in a long SOS text', () => {
  const m = buildSosSms({ name: 'A very long name indeed for a tourist', lat: 19.1, lng: 72.9, accuracy: 20, triggeredAt: T, customText: 'x'.repeat(300), note: 'SILENT ALERT: do not call or text back.' });
  assert.ok(m.text.includes('SILENT ALERT: do not call or text back.'));
  assert.ok(m.segments <= 2);
});
