import { PermissionsAndroid, Platform } from 'react-native';
import { SafeToursRelay } from '../../modules/safetours-relay';
import { apiClient, BASE_URL } from './apiClient';
import { startProblem } from '../offline/relayView';

/**
 * The app's side of the Bluetooth relay (Android only). The relay runs natively; this only sets it up and tells it
 * about the user's own SOS. Nothing here may ever stop an SOS: every failure is swallowed and reported as a status.
 */
export const relaySupported = Platform.OS === 'android' && Boolean(SafeToursRelay);

const KIND = { no_response: 'no_response', duress: 'duress' };

async function requestPermissions() {
  const P = PermissionsAndroid.PERMISSIONS;
  const bluetooth = Platform.Version >= 31 ? [P.BLUETOOTH_SCAN, P.BLUETOOTH_ADVERTISE, P.BLUETOOTH_CONNECT] : [P.ACCESS_FINE_LOCATION];
  const extra = [P.SEND_SMS, ...(Platform.Version >= 33 ? [P.POST_NOTIFICATIONS] : [])];
  const answers = await PermissionsAndroid.requestMultiple([...bluetooth, ...extra]);
  return bluetooth.every((p) => answers[p] === PermissionsAndroid.RESULTS.GRANTED);
}

/** Asks the server for this phone's signed identity. Needs internet and a signed-in user. */
async function register() {
  const publicKey = await SafeToursRelay.publicKeyAsync();
  const res = await apiClient.post('/relay/register', { publicKey });
  const { cred, credSig, serverKey } = res.data.data;
  await SafeToursRelay.configureAsync(BASE_URL, cred, credSig, serverKey);
}

export const relayService = {
  async status() {
    if (!relaySupported) return null;
    try {
      return await SafeToursRelay.statusAsync();
    } catch (e) {
      return null;
    }
  },

  /** @returns {Promise<{ok:boolean, message?:string}>} */
  async enable() {
    if (!relaySupported) return { ok: false, message: 'The relay needs the Android development build.' };
    try {
      if (!(await requestPermissions())) return { ok: false, message: startProblem('no_permission') };
      try {
        await register();
      } catch (e) {
        const known = await SafeToursRelay.statusAsync();
        if (!known.hasIdentity) return { ok: false, message: startProblem('no_identity') };
      }
      const problem = await SafeToursRelay.startAsync();
      return problem ? { ok: false, message: startProblem(problem) } : { ok: true };
    } catch (e) {
      return { ok: false, message: startProblem() };
    }
  },

  async disable() {
    if (relaySupported) await SafeToursRelay.stopAsync().catch(() => {});
  },

  /** App start / back online: restart a relay the user left on, and refresh its identity. */
  async resume() {
    if (!relaySupported) return;
    try {
      if (!(await SafeToursRelay.statusAsync()).enabled) return;
      await register().catch(() => {});
      await SafeToursRelay.startAsync();
    } catch (e) {
      /* the Safety setup screen shows the state */
    }
  },

  /** The user's SOS, also put on the relay. The alert id is the SOS's own key, so the server stores it once. */
  async sendAlert({ id, at, location, note, source }) {
    if (!relaySupported) return;
    const loc = location || {};
    const alert = { id, at, kind: KIND[source] || 'manual' };
    if (Number.isFinite(loc.latitude) && Number.isFinite(loc.longitude)) {
      alert.lat = loc.latitude;
      alert.lng = loc.longitude;
      if (Number.isFinite(loc.accuracy)) alert.acc = loc.accuracy;
      if (loc.timestamp) alert.fix = Date.parse(loc.timestamp);
    }
    if (note) alert.note = String(note).slice(0, 80);
    try {
      await SafeToursRelay.sendAlertAsync(alert);
    } catch (e) {
      /* the SOS goes on by its other routes */
    }
  },

  async cancel(id) {
    if (relaySupported) await SafeToursRelay.cancelAlertAsync(id).catch(() => {});
  },

  /** Sign-out: forget the identity and everything carried. */
  async clear() {
    if (relaySupported) await SafeToursRelay.clearAsync().catch(() => {});
  },
};
