const test = require('node:test');
const assert = require('node:assert/strict');
const { relaySummary, relayWarnings, ownAlertView } = require('./relayView');

const on = { enabled: true, running: true, hasIdentity: true, expiresAt: 2e12, bluetoothOn: true, canAdvertise: true, canText: true, authorityNumber: '9000000000', peers: 0, carrying: 0, own: [] };
const own = (extra) => ({ ...on, own: [{ id: 'a1', handedOn: 0, stored: false, authorityTexted: false, cancelled: false, hasAuthority: true, ...extra }] });

test('summary: says what is wrong before saying it is on', () => {
  assert.match(relaySummary(null), /development build/);
  assert.match(relaySummary({ ...on, enabled: false }), /^Off/);
  assert.match(relaySummary({ ...on, bluetoothOn: false }), /Bluetooth is switched off/);
  assert.match(relaySummary({ ...on, expiresAt: 1 }), /renew/);
  assert.match(relaySummary({ ...on, peers: 1 }), /^On\. 1 relay phone nearby\.$/);
});

test('warnings: no authority number and no SMS permission are stated', () => {
  assert.equal(relayWarnings(on).length, 0);
  assert.equal(relayWarnings({ ...on, authorityNumber: '', canText: false }).length, 2);
});

test('own SOS: handing it on is not "got through"', () => {
  const v = ownAlertView(own({ handedOn: 2 }), 'a1');
  assert.equal(v.title, 'Sending by Bluetooth');
  assert.deepEqual(v.lines.map((l) => l.done), [true, false, false]);
});

test('own SOS: each confirmation is shown on its own', () => {
  assert.deepEqual(ownAlertView(own({ handedOn: 1, authorityTexted: true }), 'a1').lines.map((l) => l.done), [true, false, true]);
  assert.equal(ownAlertView(own({ stored: true }), 'a1').title, 'Your message got through');
  assert.equal(ownAlertView(own({ hasAuthority: false }), 'a1').lines.length, 2);
  assert.equal(ownAlertView(on, 'other'), null);
});
