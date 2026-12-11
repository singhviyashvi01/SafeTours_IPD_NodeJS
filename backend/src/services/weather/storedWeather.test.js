const test = require('node:test');
const assert = require('node:assert/strict');
const { pickStored } = require('./storedWeather');
const { retryDelayMs } = require('../../scheduler/weatherScheduler');

const NOW = Date.parse('2026-12-11T12:00:00Z');
const obs = (name, temperatureC, ok = true) => ({ name, ok, temperatureC, condition: 'smoke', rainMmPerHour: 0, visibilityM: 3000 });
const feed = (minutesAgo, observations) => ({ updatedAt: new Date(NOW - minutesAgo * 60000), stats: { observations } });

test('the nearest good sample of the last refresh is returned, marked stale', () => {
  const out = pickStored(feed(40, [obs('Colaba', 31), obs('Goregaon', 28), obs('Borivali', 27)]), 19.165, 72.85, NOW);
  assert.equal(out.sample, 'Goregaon');
  assert.equal(out.temperature, 28);
  assert.equal(out.stale, true);
});

test('too old, too far or failed samples give nothing', () => {
  assert.equal(pickStored(feed(181, [obs('Goregaon', 28)]), 19.165, 72.85, NOW), null);
  assert.equal(pickStored(feed(5, [obs('Goregaon', 28)]), 18.52, 73.85, NOW), null);
  assert.equal(pickStored(feed(5, [obs('Goregaon', 28, false)]), 19.165, 72.85, NOW), null);
  assert.equal(pickStored(undefined, 19.165, 72.85, NOW), null);
});

test('a failed refresh is retried with growing gaps, never later than the ordinary schedule', () => {
  const half = 30 * 60000;
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => retryDelayMs(n, half, 60000)), [60000, 120000, 240000, 480000, 960000, null]);
});
