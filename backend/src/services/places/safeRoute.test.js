const test = require('node:test');
const assert = require('node:assert');
const safe = require('./safeRoute');

// A tiny town. x = east, y = north, in steps of about 100 m.
const P = (x, y) => [19.0 + y * 0.0009, 72.8 + x * 0.00095];
const along = (...points) => points.map(([x, y]) => P(x, y));
const line = (x0, x1, y) => Array.from({ length: x1 - x0 + 1 }, (_, i) => [x0 + i, y]);
const route = (points, extra = {}) => ({ path: along(...points), durationSeconds: (points.length - 1) * 80, ...extra });

// scores by block: `bad` lists [x, y, score]
const riskAt = (bad, base = 20) => (lat, lng) => {
  const x = (lng - 72.8) / 0.00095;
  const y = (lat - 19.0) / 0.0009;
  const hit = bad.find(([bx, by]) => Math.abs(x - bx) <= 0.55 && Math.abs(y - by) <= 0.55);
  const score = hit ? hit[2] : base;
  return { cell: `${Math.round(x)},${Math.round(y)}`, score, level: score > 75 ? 'RED' : score > 55 ? 'ORANGE' : score > 30 ? 'YELLOW' : 'GREEN' };
};

const straight = route(line(0, 10, 0));
const north = route([[0, 0], ...line(0, 10, 2), [10, 0]]);

test('edgesOf cuts long edges and keeps the total time, using step times when given', () => {
  const edges = safe.edgesOf({ path: along([0, 0], [10, 0], [20, 0]), durationSeconds: 300, steps: [{ from: 0, to: 1, seconds: 100 }, { from: 1, to: 2, seconds: 200 }] });
  assert.ok(edges.every((e) => e.meters <= 100.5));
  assert.ok(Math.abs(edges.reduce((s, e) => s + e.seconds, 0) - 300) < 1e-6);
  assert.ok(edges[edges.length - 1].seconds > edges[0].seconds);
});

test('a safer, longer alternative becomes "safest"; the short one stays "fastest"', () => {
  const chosen = safe.selectRoutes([straight, north], riskAt([[5, 0, 90]]));
  assert.ok(chosen.safest.m.seconds > chosen.fastest.m.seconds);
  assert.strictEqual(chosen.fastest.m.worst, 90);
  assert.strictEqual(chosen.safest.m.worst, 20);
});

test('when everything is equally safe all three are the same road', () => {
  const chosen = safe.selectRoutes([straight, north], riskAt([]));
  assert.strictEqual(chosen.safest, chosen.fastest);
  assert.strictEqual(chosen.balanced, chosen.fastest);
});

test('one dangerous stretch is not hidden by a long safe road', () => {
  const longWithRed = safe.measure(safe.edgesOf(route(line(0, 40, 0))), riskAt([[3, 0, 95]], 10));
  const shortYellow = safe.measure(safe.edgesOf(route(line(0, 20, 0))), riskAt([], 40));
  assert.ok(longWithRed.cost > shortYellow.cost);
});

test('the search joins the safe halves of two candidates, which neither offers on its own', () => {
  // two routes that cross at (5,1): the lower one is dangerous early, the upper one late
  const a = route([[0, 1], [1, 0], [2, 0], [3, 0], [4, 0], [5, 1], [6, 0], [7, 0], [8, 0], [9, 0], [10, 1]]);
  const b = route([[0, 1], [1, 2], [2, 2], [3, 2], [4, 2], [5, 1], [6, 2], [7, 2], [8, 2], [9, 2], [10, 1]]);
  const risk = riskAt([[2, 0, 90], [3, 0, 90], [7, 2, 90], [8, 2, 90]]);
  const joined = safe.selectRoutes([a, b], risk, { splice: true });
  assert.strictEqual(joined.safest.m.worst, 20);
  assert.ok(joined.safest.spliced);
  const whole = safe.selectRoutes([a, b], risk, { splice: false });
  assert.strictEqual(whole.safest.m.worst, 90); // vehicles only get whole routes
});

test('"safest" never takes an absurd detour', () => {
  const huge = { path: along([0, 0], [0, 40], [10, 40], [10, 0]), durationSeconds: 7200 };
  const chosen = safe.selectRoutes([straight, huge], riskAt([[5, 0, 90]]));
  assert.strictEqual(chosen.safest, chosen.fastest);
});

test('the balanced route is a real middle point when one exists', () => {
  const middle = route([[0, 0], ...line(0, 10, 1), [10, 0]]);
  const farther = { ...route([[0, 0], ...line(0, 10, 4), [10, 0]]), durationSeconds: 1430 };
  const risk = riskAt([[4, 0, 90], [5, 0, 90], [6, 0, 90], [5, 1, 31]], 20);
  const chosen = safe.selectRoutes([straight, middle, farther], risk, { splice: false });
  assert.strictEqual(chosen.balanced.m.worst, 31);
  assert.strictEqual(chosen.safest.m.worst, 20);
});

test('a hexagon with no data counts as medium risk, never as safe', () => {
  const noData = safe.measure(safe.edgesOf(straight), () => ({ cell: 'x', score: null, level: 'UNKNOWN' }));
  const green = safe.measure(safe.edgesOf(straight), riskAt([]));
  assert.ok(noData.cost > green.cost);
});
