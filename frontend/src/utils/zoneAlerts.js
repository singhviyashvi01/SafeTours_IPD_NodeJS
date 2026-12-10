import { Platform } from 'react-native';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { latLngToCell, gridDisk, cellToLatLng } from 'h3-js';
import * as core from '../offline/zoneCore';
import { cellRiskAt } from '../offline/deviceGeofence';
import { timeModifier } from '../offline/deviceCore';
import { bboxAround } from '../offline/cacheLogic';
import { riskCellStore } from '../storage/riskCellStore';
import { deviceLogStore } from '../storage/deviceLogStore';
import { getClientConfig, loadClientConfig } from '../services/clientConfig';
import { ensureCurrentRegion } from '../services/riskCache';
import { cachedPlacesNear } from '../services/nearby';
import { setupNotificationChannels } from '../services/pushNotifications';
import { formatAge, formatDistance } from './geo';

/**
 * Zone notifications: tells the user when they enter a Green, Yellow, Orange or Red zone, also with the screen
 * locked. The decisions are in offline/zoneCore.js; this file connects them to the phone.
 *
 * Everything is computed from the risk cells saved on the phone, so it works the same without a connection.
 * When online, the area around the user is refreshed once it is older than REFRESH_AFTER_MS.
 *
 * Off until the user switches it on (Settings). It can also be switched off for everyone:
 * EXPO_PUBLIC_ZONE_ALERTS=0 in the app, or ZONE_ALERTS=false on the server.
 *
 * Limits: background alerts need a development build and "Allow all the time" location; Expo Go only alerts while
 * the app is open. Some Android makers stop background apps to save battery.
 */
export const ZONE_TASK = 'safetours-zone-task';
export const ZONE_FENCE_TASK = 'safetours-zone-fences';

const SETTINGS_KEY = 'zone:settings';
const STATE_KEY = 'zone:state';
const NOTIFICATION_ID = 'zone-alert'; // one identifier: a new alert replaces the old one
const REFRESH_AFTER_MS = 30 * 60 * 1000;
const REFRESH_RETRY_MS = 5 * 60 * 1000;
const REFRESH_WAIT_MS = 6000;
const LOOK_RADIUS_M = 1500;
const FENCE_RADIUS_M = 3000;
const REFENCE_AFTER_M = 700;

const h3 = { latLngToCell, gridDisk, cellToLatLng };
const supported = Platform.OS === 'android' || Platform.OS === 'ios';

let queue = Promise.resolve();
let lastRefreshTry = 0;
let fenceCentre = null;

export const zoneAlertsAllowed = () => process.env.EXPO_PUBLIC_ZONE_ALERTS !== '0' && getClientConfig().zones?.enabled !== false;

export async function getZoneSettings() {
  return { enabled: false, announceGreen: false, ...((await deviceLogStore.getState(SETTINGS_KEY)) || {}) };
}

const saveSettings = async (patch) => {
  const next = { ...(await getZoneSettings()), ...patch };
  await deviceLogStore.setState(SETTINGS_KEY, next);
  return next;
};

const loadState = async () => (await deviceLogStore.getState(STATE_KEY)) || core.initialState();

/** The saved cells around a point, as lookups. */
async function localView(lat, lng, ts) {
  const riskCfg = getClientConfig().risk;
  const rows = await riskCellStore.getCellsInBox(bboxAround(lat, lng, LOOK_RADIUS_M), ts);
  const byCell = new Map(rows.map((r) => [r.h3Index, r]));
  return {
    row: (cell) => byCell.get(cell) || null,
    scoreOf: (cell) => (byCell.has(cell) ? cellRiskAt(byCell.get(cell), ts, riskCfg).totalRisk : null),
    cuts: core.cutsFrom(riskCfg.thresholds),
    night: timeModifier(new Date(ts), riskCfg).time.label === 'night',
  };
}

/** Downloads the area again when the cell underfoot is missing or old. Never throws, never waits long. */
async function refreshIfOld(lat, lng) {
  const row = await riskCellStore.getCell(latLngToCell(lat, lng, 9));
  if (row && Date.now() - row.fetchedAt < REFRESH_AFTER_MS) return;
  if (Date.now() - lastRefreshTry < REFRESH_RETRY_MS) return;
  lastRefreshTry = Date.now();
  const download = ensureCurrentRegion(lat, lng, { force: true }).catch(() => {});
  // with no saved data at all it is worth waiting a little; otherwise use what we have now
  if (!row) await Promise.race([download, new Promise((resolve) => setTimeout(resolve, REFRESH_WAIT_MS))]);
}

async function nearestHelp(lat, lng) {
  const places = await cachedPlacesNear(lat, lng).catch(() => []);
  return [['police', 'police'], ['hospital', 'hospital']]
    .map(([type, label]) => {
      const p = places.find((x) => x.type === type);
      return p ? { label, name: p.name, distance: formatDistance(p.distance) } : null;
    })
    .filter(Boolean);
}

async function post(level, content) {
  const urgent = level === 'ORANGE' || level === 'RED';
  try {
    await Notifications.scheduleNotificationAsync({
      identifier: NOTIFICATION_ID,
      content: { ...content, data: { type: 'ZONE', level }, sound: urgent },
      trigger: { channelId: urgent ? 'zone-high' : 'zone-info' },
    });
    return true;
  } catch (e) {
    console.warn('[zoneAlerts] notification failed:', e.message);
    return false;
  }
}

async function messageFor(level, score, lat, lng, view, ts) {
  const here = latLngToCell(lat, lng, 9);
  const row = view.row(here);
  const ageMs = row ? ts - row.fetchedAt : Infinity;
  return core.zoneMessage({
    level,
    score,
    reason: row ? core.reasonText({ reason: row.reason, topFactor: row.topFactor, ageMs, night: view.night }) : '',
    sectors: core.surroundings(lat, lng, view.scoreOf, view.cuts, h3),
    help: await nearestHelp(lat, lng),
    ageText: row && ageMs > REFRESH_AFTER_MS ? formatAge(ageMs) : '',
  });
}

/** Keeps the operating system's circles around the Red areas near the user. */
async function updateFences(lat, lng) {
  if (!supported || !(await TaskManager.isAvailableAsync())) return;
  if (fenceCentre && Math.hypot(lat - fenceCentre.lat, lng - fenceCentre.lng) * 111320 < REFENCE_AFTER_M) return;
  fenceCentre = { lat, lng };
  try {
    const now = Date.now();
    const riskCfg = getClientConfig().risk;
    const redFrom = core.cutsFrom(riskCfg.thresholds)[2];
    const rows = await riskCellStore.getCellsInBox(bboxAround(lat, lng, FENCE_RADIUS_M), now);
    const red = rows.filter((r) => cellRiskAt(r, now, riskCfg).totalRisk > redFrom).map((r) => r.h3Index);
    const fences = core.pickFences(red, { lat, lng }, h3, { max: Platform.OS === 'ios' ? 20 : 100 });
    if (fences.length) {
      await Location.startGeofencingAsync(ZONE_FENCE_TASK, fences.map((f) => ({ ...f, notifyOnEnter: true, notifyOnExit: false })));
    } else if (await Location.hasStartedGeofencingAsync(ZONE_FENCE_TASK)) {
      await Location.stopGeofencingAsync(ZONE_FENCE_TASK);
    }
  } catch (e) {
    fenceCentre = null;
    console.log('[zoneAlerts] geofences not set:', e.message);
  }
}

async function process_(location) {
  const settings = await getZoneSettings();
  const c = location?.coords;
  if (!settings.enabled || !c) return null;
  await loadClientConfig();
  if (!zoneAlertsAllowed()) return null;
  if (!Number.isFinite(c.accuracy) || c.accuracy > core.config.maxAccuracyMeters) return null;

  const ts = location.timestamp || Date.now();
  const state = await loadState();
  if (state.lastTs !== null && ts - state.lastTs < core.config.minSecondsBetweenReadings * 1000) return null;

  await refreshIfOld(c.latitude, c.longitude);
  const view = await localView(c.latitude, c.longitude, ts);
  const obs = core.observe(core.positionBelief(c.latitude, c.longitude, c.accuracy, h3), view.scoreOf, view.cuts);
  const out = core.step(state, { ts, likelihood: obs.likelihood, coverage: obs.coverage });

  let next = out.state;
  if (out.entered) {
    const decision = core.decideNotify(next, out.entered, ts, settings);
    next = decision.state;
    if (decision.notify) await post(out.entered, await messageFor(out.entered, obs.score, c.latitude, c.longitude, view, ts));
  }
  await deviceLogStore.setState(STATE_KEY, next);
  await updateFences(c.latitude, c.longitude);
  return out;
}

/** Feed one expo-location reading. Readings are handled one at a time; errors never reach the caller. */
export function handleZoneLocation(location) {
  queue = queue.then(() => process_(location)).catch((e) => {
    console.warn('[zoneAlerts] reading failed:', e.message);
    return null;
  });
  return queue;
}

/** True when a Red or Orange zone alert was shown recently (so a second warning is not needed). */
export async function warnedRecently(withinMs = 15 * 60 * 1000) {
  const { lastNotified } = await loadState();
  return ['ORANGE', 'RED'].some((l) => lastNotified[l] && Date.now() - lastNotified[l] < withinMs);
}

async function startTracking() {
  if (!supported || !(await TaskManager.isAvailableAsync())) return { background: false, reason: 'This build only alerts while the app is open (use the development build).' };
  const bg = await Location.requestBackgroundPermissionsAsync();
  if (bg.status !== 'granted') return { background: false, reason: 'Location is not set to "Allow all the time", so alerts only come while the app is open.' };
  if (!(await Location.hasStartedLocationUpdatesAsync(ZONE_TASK))) {
    await Location.startLocationUpdatesAsync(ZONE_TASK, {
      accuracy: Location.Accuracy.High,
      distanceInterval: 25,
      timeInterval: 15000,
      pausesUpdatesAutomatically: false,
      foregroundService: {
        notificationTitle: 'SafeTours zone alerts are on',
        notificationBody: 'You are told when you enter a new risk zone.',
        notificationColor: '#B3261E',
      },
    });
  }
  return { background: true, reason: null };
}

async function stopTracking() {
  fenceCentre = null;
  if (!supported) return;
  try {
    if (await Location.hasStartedLocationUpdatesAsync(ZONE_TASK)) await Location.stopLocationUpdatesAsync(ZONE_TASK);
    if (await Location.hasStartedGeofencingAsync(ZONE_FENCE_TASK)) await Location.stopGeofencingAsync(ZONE_FENCE_TASK);
  } catch (e) {
    console.log('[zoneAlerts] stop:', e.message);
  }
}

/** @returns {Promise<{enabled:boolean, background:boolean, reason:string|null}>} */
export async function enableZoneAlerts() {
  const off = (reason) => ({ enabled: false, background: false, reason });
  if (!supported) return off('Zone alerts need a phone.');
  if (!zoneAlertsAllowed()) return off('Zone alerts are switched off for this app.');
  await setupNotificationChannels();
  let { status } = await Notifications.getPermissionsAsync();
  if (status !== 'granted') ({ status } = await Notifications.requestPermissionsAsync());
  if (status !== 'granted') return off('Notification permission was not given.');
  const fg = await Location.requestForegroundPermissionsAsync();
  if (fg.status !== 'granted') return off('Location permission was not given.');

  await saveSettings({ enabled: true });
  await deviceLogStore.setState(STATE_KEY, core.initialState()); // switching on announces the current zone
  const tracking = await startTracking().catch((e) => ({ background: false, reason: e.message }));
  const last = await Location.getLastKnownPositionAsync().catch(() => null);
  if (last) handleZoneLocation(last);
  return { enabled: true, ...tracking };
}

export async function disableZoneAlerts() {
  await saveSettings({ enabled: false });
  await stopTracking();
  await Notifications.dismissNotificationAsync(NOTIFICATION_ID).catch(() => {});
}

/** After a restart of the app: start tracking again if the user had it on. */
export async function resumeZoneAlerts() {
  try {
    await loadClientConfig();
    if (!(await getZoneSettings()).enabled) return;
    if (!zoneAlertsAllowed()) await stopTracking();
    else if ((await Location.getBackgroundPermissionsAsync()).status === 'granted') await startTracking();
  } catch (e) {
    console.log('[zoneAlerts] not resumed:', e.message);
  }
}

/** Signing out stops everything and forgets the choice. */
export const stopZoneAlerts = () => disableZoneAlerts().catch(() => {});

export const setAnnounceGreen = (announceGreen) => saveSettings({ announceGreen });

/** "Show an alert for where I am now" (Settings): the real message for the current position, no filtering. */
export async function previewZoneAlert() {
  await loadClientConfig();
  await setupNotificationChannels();
  if ((await Notifications.getPermissionsAsync()).status !== 'granted') await Notifications.requestPermissionsAsync();
  const loc = (await Location.getLastKnownPositionAsync().catch(() => null)) || (await Location.getCurrentPositionAsync({}));
  const { latitude, longitude } = loc.coords;
  await refreshIfOld(latitude, longitude);
  const now = Date.now();
  const view = await localView(latitude, longitude, now);
  const score = view.scoreOf(latLngToCell(latitude, longitude, 9));
  if (score === null) return { shown: false, reason: 'No saved risk data for this spot. Connect once, or use "Download this area".' };
  const level = core.levelOfScore(score, view.cuts);
  const message = await messageFor(level, score, latitude, longitude, view, now);
  const shown = await post(level, message);
  return { shown, message, reason: shown ? null : 'The notification could not be shown.' };
}

if (supported) {
  TaskManager.defineTask(ZONE_TASK, async ({ data, error }) => {
    if (error) return console.warn('[zoneAlerts] task error:', error.message);
    for (const location of data?.locations || []) await handleZoneLocation(location);
    return undefined;
  });

  // The operating system wakes us when the user nears a Red area, even if position updates have been paused.
  TaskManager.defineTask(ZONE_FENCE_TASK, async ({ data, error }) => {
    if (error || data?.eventType !== Location.GeofencingEventType.Enter) return;
    const settings = await getZoneSettings();
    if (!settings.enabled) return;
    await loadClientConfig();
    const state = await loadState();
    if (state.level === 'RED') return;
    const decision = core.decideNotify(state, 'RED', Date.now(), settings);
    if (!decision.notify) return;
    await deviceLogStore.setState(STATE_KEY, decision.state);
    await post('RED', { title: 'Red zone close by', body: 'A high-risk area is within a few hundred metres. Check the map before going further.' });
  });
}
