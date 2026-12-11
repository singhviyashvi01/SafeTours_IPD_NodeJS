'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCurrentRisk, newerPosition } = require('./currentRiskCore');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const fix = (latitude, seconds = 0, accuracy = 10) => ({ latitude, longitude: 72.8, accuracy, timestamp: 1000 + seconds * 1000 });

function setup(fetchRisk) {
  const calls = [];
  let listener = null;
  const store = createCurrentRisk({
    fetchRisk: fetchRisk || (async (lat) => { calls.push(lat); return { success: true, data: { totalRiskScore: Math.round(lat) } }; }),
    cellOf: (lat) => `cell-${Math.floor(lat)}`,
    bus: { subscribe: (fn) => { listener = fn; return () => {}; }, getLast: () => null },
    every: () => 1,
    stop: () => {},
  });
  return { store, calls, move: (f) => listener(f) };
}

test('two screens get the same score, from one request, and it follows the user into the next cell', async () => {
  const { store, calls, move } = setup();
  const home = [];
  const map = [];
  store.subscribe(() => home.push(store.getState().risk));
  store.subscribe(() => map.push(store.getState().risk));
  move(fix(40.1));
  await tick();
  move(fix(40.2, 10)); // same cell: nothing new is asked
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(home.at(-1), map.at(-1));
  move(fix(32.5, 20));
  await tick();
  assert.equal(store.getState().risk.totalRiskScore, 33);
  assert.equal(store.getState().cell, 'cell-32');
});

test('a poor or older reading does not move the user to another cell', () => {
  const here = fix(40.1, 0);
  assert.equal(newerPosition(here, fix(32, 10, 300)), here);
  assert.equal(newerPosition(here, fix(32, -10)), here);
  assert.equal(newerPosition(here, fix(32, 200, 300)).latitude, 32); // but it beats a very old one
});

test('a late answer for the cell just left is dropped', async () => {
  const waiting = [];
  const { store, move } = setup((lat) => new Promise((resolve) => waiting.push(() => resolve({ success: true, data: { totalRiskScore: Math.round(lat) } }))));
  store.subscribe(() => {});
  move(fix(40, 0));
  move(fix(32, 10));
  waiting[1]();
  await tick();
  waiting[0]();
  await tick();
  assert.equal(store.getState().risk.totalRiskScore, 32);
});

test('if the new cell cannot be fetched, the old cell\'s score is not shown for it', async () => {
  let ok = true;
  const { store, move } = setup(async () => (ok ? { success: true, data: { totalRiskScore: 40 } } : { success: false, error: { message: 'offline' } }));
  store.subscribe(() => {});
  move(fix(40, 0));
  await tick();
  ok = false;
  await store.refresh();
  assert.equal(store.getState().risk.totalRiskScore, 40); // same cell: keep what we know
  move(fix(32, 10));
  await tick();
  assert.equal(store.getState().risk, null);
  assert.equal(store.getState().error, 'offline');
});
