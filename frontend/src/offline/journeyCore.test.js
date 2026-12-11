const test = require('node:test');
const assert = require('node:assert');
const core = require('./journeyCore');
const ladder = require('./ladderCore');

// metres east / north of a point in Mumbai
const at = (x, y) => [19.07 + y / 111195, 72.87 + x / (111195 * Math.cos((19.07 * Math.PI) / 180))];
const route = [at(0, 0), at(1000, 0), at(1000, 1000)];
const destination = { lat: at(1000, 1000)[0], lng: at(1000, 1000)[1] };
const journey = { path: route, mode: 'foot', destination };
const T = 1700000000000;

let seed = 7;
const noise = (sigma) => { // repeatable Gaussian noise
  const u = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  return sigma * Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
};

/** Walks through the points at 1.4 m/s with a fix every 10 s; returns every event with its time. */
function walk(points, { sigma = 8, j = journey, trip = null, start = T, accuracy = 12 } = {}) {
  let state = trip;
  let ts = start;
  const events = [];
  let [x, y] = points[0];
  for (const [tx, ty] of points.slice(1)) {
    const length = Math.hypot(tx - x, ty - y);
    const steps = Math.max(1, Math.round(length / 14));
    const [x0, y0] = [x, y];
    for (let i = 1; i <= steps; i += 1) {
      x = x0 + ((tx - x0) * i) / steps;
      y = y0 + ((ty - y0) * i) / steps;
      ts += 10000;
      const [lat, lng] = at(x + noise(sigma), y + noise(sigma));
      const out = core.observe(state, { ts, lat, lng, accuracy }, j);
      state = out.state;
      out.events.forEach((e) => events.push({ e, ts, x, y }));
    }
  }
  return { state, events, ts };
}

test('following the route with ordinary GPS noise raises nothing (50 walks)', () => {
  for (let i = 0; i < 50; i += 1) {
    const { events } = walk([[0, 0], [1000, 0], [1000, 700]], { sigma: 15, accuracy: 20 });
    assert.deepStrictEqual(events.map((e) => e.e), [], `walk ${i}`);
  }
});

test('leaving the route is noticed soon, once', () => {
  const { events } = walk([[0, 0], [500, 0], [500, -600]]);
  assert.deepStrictEqual(events.map((e) => e.e), ['DEVIATION']);
  assert.ok(-events[0].y < 250, `noticed ${Math.round(-events[0].y)} m off the route`);
});

test('one wild GPS jump is ignored', () => {
  let { state, ts } = walk([[0, 0], [300, 0]], { sigma: 0 });
  const [lat, lng] = at(300, 900);
  let out = core.observe(state, { ts: ts + 10000, lat, lng, accuracy: 12 }, journey);
  assert.deepStrictEqual(out.events, []);
  out = walk([[314, 0], [450, 0]], { sigma: 0, trip: out.state, start: ts + 10000 });
  assert.deepStrictEqual(out.events, []);
});

test('coming back to the route is reported, and leaving again can be raised again', () => {
  const away = walk([[0, 0], [400, 0], [400, -300]]);
  const back = walk([[400, -300], [400, 0], [700, 0]], { trip: away.state, start: away.ts });
  assert.deepStrictEqual(back.events.map((e) => e.e), ['BACK_ON_ROUTE']);
  const again = walk([[700, 0], [700, -300]], { trip: back.state, start: back.ts });
  assert.deepStrictEqual(again.events.map((e) => e.e), ['DEVIATION']);
});

test('walking back along the route is the wrong way', () => {
  const { events } = walk([[0, 0], [800, 0], [300, 0]]);
  assert.deepStrictEqual(events.map((e) => e.e), ['WRONG_WAY']);
});

test('without a road route, only a clear move away from the destination counts', () => {
  const noRoute = { mode: 'foot', destination };
  assert.deepStrictEqual(walk([[0, 0], [0, -150], [1000, -150], [1000, 800]], { j: noRoute }).events, []);
  assert.deepStrictEqual(walk([[0, 0], [-900, 0]], { j: noRoute }).events.map((e) => e.e), ['WRONG_WAY']);
});

test('overdue is raised once per expected time, silence once per gap', () => {
  const { state, ts } = walk([[0, 0], [300, 0]]);
  const j = { eta: ts + 60000 };
  assert.deepStrictEqual(core.tick(state, j, ts + 100000).events, []);
  const late = core.tick(state, j, ts + 200000);
  assert.deepStrictEqual(late.events, ['OVERDUE']);
  assert.deepStrictEqual(core.tick(late.state, j, ts + 300000).events, []);
  const quiet = core.tick(late.state, j, ts + 700000);
  assert.deepStrictEqual(quiet.events, ['SILENT']);
  assert.deepStrictEqual(core.tick(quiet.state, j, ts + 900000).events, []);
});

test('silence after being at a station is expected', () => {
  const { state, ts } = walk([[0, 0], [300, 0]]);
  assert.deepStrictEqual(core.tick(state, { stations: [at(320, 0)] }, ts + 700000).events, []);
});

test('simplify keeps the shape within 10 m and drops the rest', () => {
  const dense = Array.from({ length: 101 }, (_, i) => at(i * 10, i % 2));
  const thin = core.simplify([...dense, at(1000, 500)]);
  assert.ok(thin.length <= 4, `${thin.length} points`);
  assert.ok(core.matchRoute(thin, at(500, 0)).distance < 10);
});

test('a route that doubles back keeps the progress already made', () => {
  const uTurn = [at(0, 0), at(500, 0), at(500, 20), at(0, 20)];
  assert.ok(core.matchRoute(uTurn, at(100, 10), 950).progress > 500);
  assert.ok(core.matchRoute(uTurn, at(100, 10), 60).progress < 500);
});

// ── with the ladder ──────────────────────────────────────────────────────────
const started = (extra = {}) => ladder.startJourney(ladder.initialState(), { id: 'j', destination, ...extra });

test('a journey alarm always rings before the SOS, even in Red', () => {
  const s = ladder.raise(started(), T, 'DEVIATION', 'RED');
  assert.deepStrictEqual(s.active.steps.map((x) => [x.kind, (x.at - T) / 1000]), [['prompt', 0], ['alarm', 30], ['send', 60]]);
  const { actions } = ladder.tick(s, T + 61000);
  assert.strictEqual(actions[actions.length - 1].reason, 'DEVIATION');
});

test('one question at a time, none while quiet, and returning ends it except in Red', () => {
  let s = ladder.raise(started(), T, 'DEVIATION', 'YELLOW');
  assert.strictEqual(ladder.raise(s, T, 'WRONG_WAY', 'YELLOW'), s);
  assert.strictEqual(ladder.clear(s, 'DEVIATION').active, null);
  const red = ladder.raise(started(), T, 'DEVIATION', 'RED');
  assert.ok(ladder.clear(red, 'DEVIATION').active);
  const quiet = ladder.answer(s, T, { snoozeMinutes: 15 });
  assert.strictEqual(ladder.raise(quiet, T + 60000, 'DEVIATION', 'RED').active, null);
});

test('waiting at a station, or at a traffic light in a car, is not a worrying stop', () => {
  const stopped = (extra, level, minutes) => {
    let s = started(extra);
    const [lat, lng] = at(0, 0);
    s = ladder.observe(s, { ts: T, lat, lng, accuracy: 10 }, level);
    return Boolean(ladder.tick(s, T + minutes * 60000).state.active);
  };
  assert.strictEqual(stopped({}, 'ORANGE', 6), true);
  assert.strictEqual(stopped({ stations: [at(50, 0)] }, 'ORANGE', 6), false);
  assert.strictEqual(stopped({ stations: [at(50, 0)] }, 'ORANGE', 16), true);
  assert.strictEqual(stopped({ stations: [at(50, 0)] }, 'RED', 3), true);
  assert.strictEqual(stopped({ mode: 'car' }, 'RED', 3), false);
  assert.strictEqual(stopped({ mode: 'car' }, 'RED', 4), true);
});
