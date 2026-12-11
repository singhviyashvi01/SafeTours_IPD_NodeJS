'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const p = require('./progressCore');

const LAT = 19.165;
const LNG = 72.845;
const M = 1 / 111320; // degrees of latitude in one metre
const T = Date.UTC(2026, 11, 11, 10, 0, 0);
const START = [LNG, LAT];
const END = [LNG, LAT + 850 * M];
const fix = (north, seconds, accuracy = 20, east = 0) => ({ latitude: LAT + north * M, longitude: LNG + east * M, accuracy, timestamp: T + seconds * 1000 });
const feed = (fixes) => fixes.reduce((track, f) => p.observe(track, f), p.initialTrack());
const percent = (fixes) => p.progressOf(feed(fixes), START, END).percent;

test('standing still with GPS jitter stays at 0%', () => {
  const jitter = [0, 43, -30, 38, 12, -41, 45, 3].map((n, i) => fix(n, i * 15));
  assert.equal(percent(jitter), 0);
});

test('a single large GPS jump does not count as progress', () => {
  assert.equal(percent([fix(0, 0), fix(300, 20), fix(5, 40)]), 0);
});

test('two jumps in different directions do not confirm each other', () => {
  assert.equal(percent([fix(0, 0), fix(200, 20), fix(0, 40, 20, 200)]), 0);
});

test('real walking is followed', () => {
  const walk = Array.from({ length: 21 }, (_, i) => fix(i * 30, i * 25, 10));
  const out = p.progressOf(feed(walk), START, END);
  assert.ok(out.percent >= 62 && out.percent <= 72, `got ${out.percent}`);
});

test('a fast ride is followed', () => {
  const ride = Array.from({ length: 6 }, (_, i) => fix(i * 150, i * 10, 10));
  assert.ok(percent(ride) >= 70);
});

test('poor or unknown accuracy is ignored, and no trusted position means no number', () => {
  assert.equal(percent([fix(0, 0), fix(500, 20, 120), fix(520, 40, null)]), 0);
  assert.equal(p.progressOf(feed([fix(500, 0, 120)]), START, END), null);
});
