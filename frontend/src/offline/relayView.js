'use strict';

/**
 * What the screens say about the Bluetooth relay. Plain functions of the native status (services/relayService.js),
 * so the wording is tested: it must never claim more than happened.
 */
const START_PROBLEMS = {
  no_ble: 'This phone does not have Bluetooth Low Energy.',
  no_permission: 'Bluetooth permission was not given.',
  no_identity: 'Connect to the internet once to set up the relay.',
  background_start_blocked: 'Android did not let the relay start while the app was in the background. Open the app.',
};

const startProblem = (code) => START_PROBLEMS[code] || 'The relay could not start.';

/** One line for Safety setup. */
function relaySummary(s, now = Date.now()) {
  if (!s) return 'Needs the Android development build.';
  if (!s.enabled) return 'Off. Your SOS is not sent by Bluetooth, and you do not pass on others.';
  if (!s.hasIdentity || s.expiresAt < now) return 'Connect to the internet once to renew the relay.';
  if (!s.bluetoothOn) return 'Bluetooth is switched off: turn it on.';
  if (!s.running) return 'Not running. Open this screen again, or switch it off and on.';
  if (!s.canAdvertise) return 'This phone cannot broadcast, so others cannot hand alerts to it.';
  const phones = s.peers === 1 ? '1 relay phone nearby' : `${s.peers} relay phones nearby`;
  return `On. ${phones}${s.carrying ? `, carrying ${s.carrying} alert(s)` : ''}.`;
}

/** Warnings that matter even though the relay is on. */
function relayWarnings(s) {
  if (!s || !s.enabled) return [];
  const out = [];
  if (!s.authorityNumber) out.push('No authority number is set on the server, so relayed alerts are only uploaded, not texted.');
  if (!s.canText) out.push('SMS permission is off: this phone cannot text an alert it relays.');
  return out;
}

/**
 * The status of the user's own SOS on the relay, or null when this SOS is not on it.
 * @returns {{title:string, lines:{text:string, done:boolean}[]}|null}
 */
function ownAlertView(s, alertId) {
  const a = s && (s.own || []).find((x) => x.id === alertId);
  if (!a) return null;
  if (a.cancelled) return { title: 'Bluetooth relay: cancelled', lines: [{ text: 'Nearby phones are being told to stop.', done: true }] };
  const lines = [
    { text: a.handedOn > 0 ? `Passed to ${a.handedOn} nearby phone(s)` : s.peers > 0 ? 'Handing it to a nearby phone…' : 'Looking for a nearby relay phone…', done: a.handedOn > 0 },
    { text: a.stored ? 'Saved on the SafeTours server' : 'Not yet confirmed by the server', done: a.stored },
  ];
  if (a.hasAuthority) lines.push({ text: a.authorityTexted ? 'Texted to the authority by a relay phone' : 'Not yet texted to the authority', done: a.authorityTexted });
  const title = a.stored || a.authorityTexted ? 'Your message got through' : 'Sending by Bluetooth';
  return { title, lines };
}

module.exports = { relaySummary, relayWarnings, ownAlertView, startProblem };
