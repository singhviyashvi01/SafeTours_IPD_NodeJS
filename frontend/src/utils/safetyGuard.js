import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { latLngToCell, gridDisk, cellToLatLng } from 'h3-js';
import * as core from '../offline/ladderCore';
import * as trips from '../offline/journeyCore';
import * as zones from '../offline/zoneCore';
import { cellRiskAt } from '../offline/deviceGeofence';
import { bboxAround } from '../offline/cacheLogic';
import { riskCellStore } from '../storage/riskCellStore';
import { deviceLogStore } from '../storage/deviceLogStore';
import { getClientConfig, loadClientConfig } from '../services/clientConfig';
import { connectivityStore } from '../connectivity/connectivityStore';
import { sosService } from '../services/sos';
import { triggerSos, retryPendingSms } from '../services/sosDispatcher';
import { setupNotificationChannels } from '../services/pushNotifications';
import { locationBus } from './locationBus';

/**
 * The phone side of the escalation ladder (rules: offline/ladderCore.js).
 *
 * It is advanced by every location reading (foreground watch and the journey's background service) and, while the
 * app is open, once a second. Prompts are also handed to Android in advance as scheduled notifications, so they
 * appear even if the app is asleep. The SOS itself needs the app's code to run: if the system kills the app
 * completely, no text can be sent from the phone.
 *
 * Journey checks (left the route, wrong way, overdue, no position) come from offline/journeyCore and use the same
 * prompts; EXPO_PUBLIC_JOURNEY_ANOMALIES=0 or JOURNEY_ANOMALIES=false on the server switches them off.
 *
 * Off: EXPO_PUBLIC_SOS_LADDER=0, SOS_LADDER=false on the server, or the switches in Settings > Safety setup.
 */
const SETTINGS_KEY = 'ladder:settings';
const STATE_KEY = 'ladder:state';
const ROUTE_KEY = 'ladder:route';
const NOTE_PREFIX = 'ladder-';
const PENDING_POLL_MS = 30000;

const h3 = { latLngToCell, gridDisk, cellToLatLng };
const listeners = new Set();
let state = null;
let queue = Promise.resolve();
let lastPoll = 0;
let savedRoute; // the chosen route, kept apart from the state because it is large

export const DEFAULT_SETTINGS = {
  stopChecks: false, // prompt when the user stops during a journey
  routeChecks: false, // prompt when the user leaves the route, goes the wrong way, is overdue or goes silent
  backupSms: true, // text the contacts from this phone when a server safety check is not answered
  emergencyTextEnabled: false,
  emergencyNumber: '', // empty on purpose: the user types it. Never prefilled with a real emergency number.
  emergencyRedOnly: false,
};

export const ladderAllowed = () => process.env.EXPO_PUBLIC_SOS_LADDER !== '0' && getClientConfig().ladder?.enabled !== false;

export const anomaliesAllowed = () => ladderAllowed() && process.env.EXPO_PUBLIC_JOURNEY_ANOMALIES !== '0' && getClientConfig().routes?.anomaliesEnabled !== false;

const loadRoute = async () => {
  if (savedRoute === undefined) savedRoute = (await deviceLogStore.getState(ROUTE_KEY)) || null;
  return savedRoute;
};
/** The route chosen for this journey, or null. */
export async function getGuardRoute(journeyId) {
  const route = await loadRoute();
  return route && route.journeyId === String(journeyId) ? route : null;
}
/** What journeyCore needs to know about the journey. */
async function tripJourney() {
  const route = await getGuardRoute(state.journey.id);
  return { ...state.journey, path: route && route.source !== 'straight-line' ? route.path : null };
}

export async function getGuardSettings() {
  return { ...DEFAULT_SETTINGS, ...((await deviceLogStore.getState(SETTINGS_KEY)) || {}) };
}
export async function saveGuardSettings(patch) {
  const next = { ...(await getGuardSettings()), ...patch };
  await deviceLogStore.setState(SETTINGS_KEY, next);
  return next;
}

const load = async () => {
  if (!state) state = (await deviceLogStore.getState(STATE_KEY)) || core.initialState();
  return state;
};

const emit = () => listeners.forEach((fn) => { try { fn(state); } catch (e) { /* listener bug */ } });

/** Every change goes through here, one at a time. */
function run(fn) {
  queue = queue.then(async () => {
    await load();
    const before = JSON.stringify(state);
    await fn();
    if (JSON.stringify(state) !== before) {
      await deviceLogStore.setState(STATE_KEY, state);
      emit();
    }
  }).catch((e) => console.warn('[safetyGuard]', e.message));
  return queue;
}

// ── notifications handed to the system in advance ───────────────────────────

export const promptReason = (active) => (active?.reason && trips.REASON_TEXT[active.reason])
  || `You have been stopped for a while${active?.level ? ` in a ${active.level.toLowerCase()} zone` : ''}.`;

const STEP_TEXT = {
  prompt: (s, active) => ({ title: 'Are you OK?', body: `${promptReason(active)} Open SafeTours and answer (${s.n} of ${s.of}).` }),
  alarm: () => ({ title: 'ALARM: answer now', body: 'Your contacts will be texted if you do not answer.' }),
};

async function cancelScheduled() {
  for (let i = 0; i < 6; i += 1) {
    await Notifications.cancelScheduledNotificationAsync(`${NOTE_PREFIX}${i}`).catch(() => {});
    await Notifications.dismissNotificationAsync(`${NOTE_PREFIX}${i}`).catch(() => {});
  }
}

async function schedule(active) {
  try {
    await setupNotificationChannels();
    if ((await Notifications.getPermissionsAsync()).status !== 'granted') return false;
    await cancelScheduled();
    const steps = active.steps.filter((s) => STEP_TEXT[s.kind]);
    for (let i = 0; i < steps.length; i += 1) {
      const soon = steps[i].at <= Date.now() + 1000;
      await Notifications.scheduleNotificationAsync({
        identifier: `${NOTE_PREFIX}${i}`,
        content: { ...STEP_TEXT[steps[i].kind](steps[i], active), data: { type: 'SAFETY_LADDER' }, sound: true },
        trigger: soon ? { channelId: 'safety-check' } : { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(steps[i].at), channelId: 'safety-check' },
      });
    }
    return true;
  } catch (e) {
    console.warn('[safetyGuard] could not schedule prompts:', e.message);
    return false;
  }
}

const ETA_NOTE = 'journey-eta';

const cancelEtaReminder = () => Notifications.cancelScheduledNotificationAsync(ETA_NOTE).catch(() => {});

/**
 * Handed to Android when the journey starts or its ETA changes, so the phone speaks up at the arrival time even when
 * the app is in the background and there is no push (Expo Go). The question and its countdown stay on the server.
 */
async function scheduleEtaReminder(eta) {
  await cancelEtaReminder();
  if (!eta || eta <= Date.now()) return;
  try {
    await setupNotificationChannels();
    if ((await Notifications.getPermissionsAsync()).status !== 'granted') return;
    await Notifications.scheduleNotificationAsync({
      identifier: ETA_NOTE,
      content: { title: 'Journey time is up', body: 'Open SafeTours and confirm you are okay.', data: { type: 'SAFETY_CHECK' }, sound: true },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(eta), channelId: 'safety-check' },
    });
  } catch (e) {
    console.warn('[safetyGuard] could not schedule the arrival reminder:', e.message);
  }
}

// ── actions ─────────────────────────────────────────────────────────────────

async function sendUnanswered(action) {
  const settings = await getGuardSettings();
  const journeyId = state.journey?.id;
  await triggerSos({
    source: 'no_response',
    reason: action.source === 'check' ? 'No answer to the safety check.'
      : action.source === 'anomaly' ? `No answer. ${trips.REASON_TEXT[action.reason]}`
        : 'No answer after stopping during a journey.',
    journeyId,
    unattended: true,
    note: 'No reply to safety check.',
    emergencyNumber: core.emergencyRecipient({ source: 'no_response', level: action.level }, settings),
  });
  await Notifications.scheduleNotificationAsync({
    identifier: `${NOTE_PREFIX}sent`,
    content: { title: 'SOS started', body: 'There was no answer in time. Open SafeTours to see who was alerted.', data: { type: 'SAFETY_LADDER' } },
    trigger: { channelId: 'sos' },
  }).catch(() => {});
}

/** A journey event becomes a prompt, or ends one. */
async function onTripEvents(events, level, now) {
  for (const event of events) {
    if (event === 'BACK_ON_ROUTE') {
      const before = state.active;
      state = core.clear(state, 'DEVIATION');
      if (before && !state.active) await cancelScheduled();
    } else state = core.raise(state, now, event, level);
  }
}

async function advance(now = Date.now()) {
  if (state.journey && ladderAllowed() && anomaliesAllowed() && (await getGuardSettings()).routeChecks) {
    const out = trips.tick(state.trip, await tripJourney(), now);
    state = { ...state, trip: out.state };
    await onTripEvents(out.events, state.stop?.level, now);
  }
  // a journey prompt that has not been handed to the system yet
  if (state.active?.kind === 'anomaly' && !state.active.scheduled && state.active.done === 0) {
    state = { ...state, active: { ...state.active, scheduled: await schedule(state.active) } };
  }
  const out = core.tick(state, now);
  state = out.state;
  for (const action of out.actions) {
    if (action.kind === 'start') {
      state = { ...state, active: state.active && { ...state.active, scheduled: await schedule(state.active) } };
    } else if (action.kind === 'send') {
      await deviceLogStore.setState(STATE_KEY, state); // first, so a restart cannot send twice
      await cancelScheduled();
      await sendUnanswered(action);
      state = { ...state, sentAt: Date.now() }; // the open app shows "SOS started"
    }
  }
}

async function zoneAt(lat, lng, ts) {
  const riskCfg = getClientConfig().risk;
  const rows = await riskCellStore.getCellsInBox(bboxAround(lat, lng, 600), ts);
  const byCell = new Map(rows.map((r) => [r.h3Index, r]));
  const cuts = zones.cutsFrom(riskCfg.thresholds);
  const scoreOf = (c) => (byCell.has(c) ? cellRiskAt(byCell.get(c), ts, riskCfg).totalRisk : null);
  const { score } = zones.observe(zones.positionBelief(lat, lng, 20, h3), scoreOf, cuts);
  return score === null ? null : zones.levelOfScore(score, cuts);
}

/** A server check the phone should back up (needs "text from this phone"). */
async function adopt(check) {
  const settings = await getGuardSettings();
  if (!settings.backupSms || !ladderAllowed()) return;
  state = core.adoptCheck(state, check, Date.now());
  // the server is asking about the arrival time itself: the phone does not ask a second time
  const eta = state.journey?.eta;
  if (state.trip && eta && Date.now() >= eta) state = { ...state, trip: trips.acknowledge(state.trip, 'OVERDUE', state.journey) };
}

// ── public ──────────────────────────────────────────────────────────────────

/** One expo-location reading. `publish` is for the background task only: the foreground readings come FROM the bus. */
export function guardLocation(location, { safetyCheck = null, publish = false } = {}) {
  return run(async () => {
    const c = location?.coords;
    if (c && publish) locationBus.publish(location); // so an SOS from the background has the newest position
    await loadClientConfig();
    if (safetyCheck) await adopt(safetyCheck);
    const settings = await getGuardSettings();
    const routeChecks = settings.routeChecks && anomaliesAllowed();
    if (c && state.journey && (settings.stopChecks || routeChecks) && ladderAllowed() && Number.isFinite(c.accuracy)) {
      const ts = location.timestamp || Date.now();
      const level = await zoneAt(c.latitude, c.longitude, ts);
      const fix = { ts, lat: c.latitude, lng: c.longitude, accuracy: c.accuracy, speed: c.speed ?? undefined };
      if (settings.stopChecks) state = core.observe(state, fix, level);
      if (routeChecks) {
        const out = trips.observe(state.trip, fix, await tripJourney());
        state = { ...state, trip: out.state };
        await onTripEvents(out.events, level, Date.now());
      }
    }
    if (settings.backupSms && state.journey && Date.now() - lastPoll > PENDING_POLL_MS && !connectivityStore.getState().isOffline) {
      lastPoll = Date.now();
      const res = await sosService.getPending(); // the "not arrived in time" check is created by the server
      if (res.success && res.data) await adopt(res.data);
    }
    await advance();
    await retryPendingSms();
  });
}

export const guardTick = () => run(() => advance());

export const adoptSafetyCheck = (check) => run(() => adopt(check));

export const startGuardJourney = (journey) => run(async () => {
  const dest = journey?.destination?.coordinates; // GeoJSON [lng, lat]
  const route = await getGuardRoute(journey._id);
  state = core.startJourney(state, {
    id: String(journey._id),
    destination: Array.isArray(dest) ? { lat: Number(dest[1]), lng: Number(dest[0]) } : null,
    eta: journey.expectedArrivalTime ? new Date(journey.expectedArrivalTime).getTime() : null,
    ...(route ? { mode: route.mode, stations: route.stations } : {}),
  });
  await scheduleEtaReminder(state.journey?.eta);
});

/** The route the user chose when starting the journey: shown on the map, and what "left the route" is measured from. */
export const saveGuardRoute = (journeyId, route) => run(async () => {
  savedRoute = {
    journeyId: String(journeyId),
    path: trips.simplify(route.path || []),
    stations: route.stations || [],
    mode: route.mode,
    source: route.source,
    distanceMeters: route.distanceMeters,
    durationSeconds: route.durationSeconds,
    risk: route.risk,
  };
  await deviceLogStore.setState(ROUTE_KEY, savedRoute);
  if (state.journey?.id === String(journeyId)) state = { ...state, journey: { ...state.journey, mode: route.mode, stations: savedRoute.stations }, trip: null };
});

export const endGuardJourney = () => run(async () => {
  await cancelEtaReminder();
  if (!state.journey) return;
  if (state.active && state.active.kind !== 'check') await cancelScheduled();
  state = { ...core.endJourney(state), trip: null };
});

function acknowledgeTrip(options) {
  const reason = state.active?.reason || (options?.checkId ? 'OVERDUE' : null);
  if (reason && state.journey) state = { ...state, trip: trips.acknowledge(state.trip, reason, state.journey) };
}

/** The user answered "I'm safe" (or "staying here"). */
export const guardSafe = (options) => run(async () => {
  acknowledgeTrip(options);
  state = core.answer(state, Date.now(), options);
  await cancelScheduled();
});

/** SOS right now from a ladder prompt. */
export const guardSendNow = () => run(async () => {
  state = core.answer(state, Date.now());
  await cancelScheduled();
  triggerSos({ source: 'safety_check', reason: 'The user asked for help from a safety prompt.', journeyId: state.journey?.id }).catch(() => {});
});

/** The duress PIN: look safe, send silently. Contacts only. */
export const guardDuress = (options) => run(async () => {
  acknowledgeTrip(options);
  state = core.answer(state, Date.now(), options);
  await cancelScheduled();
  triggerSos({ source: 'duress', reason: 'Duress code entered.', journeyId: state.journey?.id, unattended: true, silent: true, note: 'SILENT ALERT: do not call or text back.' }).catch(() => {});
});

export const stopGuard = () => run(async () => {
  await cancelEtaReminder();
  await cancelScheduled();
  state = core.initialState();
  savedRoute = null;
  await deviceLogStore.setState(ROUTE_KEY, null);
});

export function subscribeGuard(fn) {
  listeners.add(fn);
  load().then(() => fn(state));
  return () => listeners.delete(fn);
}

export const guardSupported = Platform.OS === 'android' || Platform.OS === 'ios';
