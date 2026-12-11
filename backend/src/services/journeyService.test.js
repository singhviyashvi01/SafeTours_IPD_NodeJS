const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const stub = (rel, exports) => {
  const resolved = require.resolve(path.join(__dirname, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};
const ETA = new Date('2026-12-11T10:00:00Z');
const journey = { _id: 'j1', userId: 'u1', expectedArrivalTime: ETA, startLocation: { coordinates: [72.8, 19.1] }, lastKnownLocation: { coordinates: [72.8, 19.1] } };
const released = [];
let outcome;
stub('../models/Journey', {
  find: () => ({ limit: () => ({ lean: async () => [journey] }) }),
  findOneAndUpdate: async () => journey,
  updateOne: async (filter, update) => released.push(update.$set.etaPromptedFor),
});
stub('../models/Location', {});
stub('./notificationService', { notify: async () => ({}) });
stub('./sosService', {
  createSafetyCheck: async () => { if (outcome.error) throw new Error('db'); return outcome.check; },
  getPending: async () => outcome.pending,
});
const journeyService = require('./journeyService');

const run = async (o) => { outcome = o; released.length = 0; await journeyService.processEtaDue(new Date(ETA.getTime() + 1000)); return released; };

test('the arrival time is given back when the question could not be asked yet', async () => {
  assert.deepEqual(await run({ check: null, pending: { id: 'other' } }), [null]);
  assert.deepEqual(await run({ error: true }), [null]);
});

test('it stays taken once asked, or when this journey already has an SOS', async () => {
  assert.deepEqual(await run({ check: { id: 'c' } }), []);
  assert.deepEqual(await run({ check: null, pending: null }), []);
});
