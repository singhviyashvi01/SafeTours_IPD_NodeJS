'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h3 = require('h3-js');
const core = require('./zoneCore');
const { clientConfigDefaults } = require('./offlineConfig');

const CUTS = core.cutsFrom(clientConfigDefaults.risk.thresholds);
const HERE = { lat: 19.076, lng: 72.8777 };
const T = Date.UTC(2026, 9, 6, 6, 0, 0);

/** Feeds readings of the given scores, 15 s apart, to the state machine. */
function run(scores, { state = core.initialState(), accuracy = 10, start = T } = {}) {
  const entered = [];
  let s = state;
  scores.forEach((score, i) => {
    const obs = core.observe(core.positionBelief(HERE.lat, HERE.lng, accuracy, h3), () => score, CUTS);
    const out = core.step(s, { ts: start + i * 15000, ...obs });
    s = out.state;
    if (out.entered) entered.push(out.entered);
  });
  return { state: s, entered };
}

test('the cut points are the zone limits 30 / 55 / 75', () => {
  assert.deepEqual(CUTS, [30, 55, 75]);
});

test('membership is soft at a border and sums to one', () => {
  const m = core.membership(55, CUTS);
  assert.ok(Math.abs(m[1] - 0.5) < 0.01 && Math.abs(m[2] - 0.5) < 0.01);
  assert.ok(Math.abs(core.membership(10, CUTS).reduce((a, b) => a + b) - 1) < 1e-9);
});

test('the error circle spreads over more hexagons when GPS is worse', () => {
  const sharp = core.positionBelief(HERE.lat, HERE.lng, 5, h3);
  const blurry = core.positionBelief(HERE.lat, HERE.lng, 100, h3);
  assert.ok(blurry.size > sharp.size);
  assert.ok(Math.abs([...blurry.values()].reduce((a, b) => a + b) - 1) < 1e-3);
});

test('the first zone is told at once; a change needs a second reading', () => {
  assert.deepEqual(run([10]).entered, ['GREEN']);
  assert.deepEqual(run([10, 10, 90]).entered, ['GREEN']);
  assert.deepEqual(run([10, 10, 90, 90]).entered, ['GREEN', 'RED']);
});

test('a single GPS jump does not notify', () => {
  assert.deepEqual(run([10, 10, 90, 10, 10, 90, 10]).entered, ['GREEN']);
});

test('a score hovering on a border does not flap', () => {
  const { entered } = run([40, 40, 56, 54, 56, 54, 56, 54, 56, 54, 56, 54]);
  assert.ok(entered.length <= 2, entered.join()); // at most one step up, never back and forth
});

test('leaving takes more certainty than entering', () => {
  // 76 is only just Red: enough to enter from below; 74 is just as close to the line but not enough to leave
  const up = run([76, 76, 76, 76], { state: run([60, 60]).state, start: T + 60000 });
  assert.deepEqual(up.entered, ['RED']);
  const down = run([74, 74, 74, 74], { state: run([90, 90]).state, start: T + 60000 });
  assert.deepEqual(down.entered, []);
  const clear = run([62, 62, 62, 62], { state: run([90, 90]).state, start: T + 60000 });
  assert.deepEqual(clear.entered, ['ORANGE']);
});

test('no data is never green and changes nothing', () => {
  const obs = core.observe(core.positionBelief(HERE.lat, HERE.lng, 10, h3), () => null, CUTS);
  const out = core.step(core.initialState(), { ts: T, ...obs });
  assert.equal(obs.coverage, 0);
  assert.equal(obs.score, null);
  assert.equal(out.state.level, null);
  assert.ok(out.noData);
});

test('old and repeated readings are ignored; after a long gap the zone is told again', () => {
  const { state } = run([90]);
  assert.equal(run([10, 10], { state, start: T - 60000 }).state.level, 'RED');
  assert.deepEqual(run([90], { state, start: T + 3600000 }).entered, ['RED']);
});

test('green is quiet after the first time, and each zone has a cooldown', () => {
  let state = core.initialState();
  const ask = (level, minutes, options) => {
    const d = core.decideNotify(state, level, T + minutes * 60000, options);
    state = d.state;
    return d.notify;
  };
  assert.equal(ask('GREEN', 0), true);
  assert.equal(ask('GREEN', 120), false);
  assert.equal(ask('GREEN', 240, { announceGreen: true }), true);
  assert.equal(ask('ORANGE', 0), true);
  assert.equal(ask('ORANGE', 10), false);
  assert.equal(ask('RED', 10), true);
  assert.equal(ask('ORANGE', 20), true);
});

test('the same fix delivered twice cannot count as two readings', () => {
  const { state } = run([10, 10]);
  const obs = core.observe(core.positionBelief(HERE.lat, HERE.lng, 10, h3), () => 90, CUTS);
  const once = core.step(state, { ts: state.lastTs + 15000, ...obs });
  const twice = core.step(once.state, { ts: state.lastTs + 16000, ...obs });
  assert.equal(twice.entered, null);
  assert.equal(twice.state, once.state);
});

test('surroundings name the direction of the danger', () => {
  const north = (cell) => (h3.cellToLatLng(cell)[0] > HERE.lat + 0.002 ? 90 : 10);
  const sectors = core.surroundings(HERE.lat, HERE.lng, north, CUTS, h3);
  assert.equal(sectors.find((s) => s.direction === 'north').level, 'RED');
  assert.equal(sectors.find((s) => s.direction === 'south').level, 'GREEN');
  assert.equal(core.aroundText(sectors, 'GREEN').startsWith('Around: north Red'), true);
  assert.deepEqual(core.surroundings(HERE.lat, HERE.lng, () => null, CUTS, h3), []);
});

test('the message has score, reason, directions and help, and says when data is old', () => {
  const m = core.zoneMessage({
    level: 'ORANGE', score: 62.4, reason: 'Reports here mention theft', sectors: [{ direction: 'east', level: 'RED' }],
    help: [{ label: 'police', name: 'Dadar Police Station', distance: '400 m' }], ageText: '2 h ago',
  });
  assert.equal(m.title, 'Orange zone · risk 62/100');
  assert.equal(m.body, 'Reports here mention theft. Stay alert and prefer busy, lit streets. Around: east Red. Nearest: police 400 m (Dadar Police Station). Saved data from 2 h ago.');
});

test('an old "late at night" reason is not repeated by day', () => {
  const at = (extra) => core.reasonText({ reason: 'Late at night', topFactor: 'crime', ageMs: 60000, night: true, ...extra });
  assert.equal(at(), 'Late at night');
  assert.equal(at({ night: false }), 'Mainly crime history');
  assert.equal(at({ ageMs: 5 * 3600000 }), 'Mainly crime history');
});

test('geofences cover every Red hexagon with far fewer circles, within the limit', () => {
  const red = h3.gridDisk(h3.latLngToCell(HERE.lat, HERE.lng, 9), 4); // 61 hexagons
  const fences = core.pickFences(red, HERE, h3, { max: 100 });
  const covered = new Set(fences.flatMap((f) => h3.gridDisk(f.identifier.slice(4), 1)));
  assert.ok(red.every((c) => covered.has(c)));
  assert.ok(fences.length < red.length / 3, `${fences.length} circles`);
  assert.equal(core.pickFences(red, HERE, h3, { max: 5 }).length, 5);
});
