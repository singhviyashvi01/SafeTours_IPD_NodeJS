'use strict';

/**
 * ladderCore: the escalation ladder (pure; the phone side is utils/safetyGuard.js).
 *
 * A zone alone never triggers an SOS. It needs a trigger, and the zone sets the speed:
 *   'stop'   during a journey, the user has not moved for a while
 *   'anomaly' the journey looks wrong (offline/journeyCore.js: off the route, wrong way, overdue, no position)
 *   'check'  the server asked "Are you safe?" and the phone makes sure an unanswered check still texts somebody
 *
 * Every step is an absolute clock time kept in the state, so a paused or restarted app carries on correctly.
 *
 * Stop detection: an accuracy-weighted anchor point. A fix inside (STOP_RADIUS + its own accuracy) refines the
 * anchor; the user counts as moving only after two fixes in a row outside it (or a clear reported speed), so one
 * GPS jump neither resets the clock nor hides a stop.
 *
 * Moving does not prove the user is safe (a carried-off phone moves too). A running stop prompt ends by itself only
 * when the user gets clearly CLOSER to their destination, and never in a Red zone.
 */

// Plan section 7.3. Green has no alarm time in the plan; 60 s is used, as for Yellow.
const RUNGS = {
  GREEN: { stopMinutes: 15, prompts: 3, everySeconds: 180, alarmSeconds: 60 },
  YELLOW: { stopMinutes: 10, prompts: 3, everySeconds: 120, alarmSeconds: 60 },
  ORANGE: { stopMinutes: 5, prompts: 2, everySeconds: 60, alarmSeconds: 30 },
  RED: { stopMinutes: 2, prompts: 1, everySeconds: 30, alarmSeconds: 0 },
};
const LEVEL_RANK = { GREEN: 0, YELLOW: 1, ORANGE: 2, RED: 3 };

const config = {
  stopRadiusMeters: 40,
  maxAccuracyMeters: 100,
  movingSpeed: 1.5, // m/s reported by the GPS
  towardMeters: 150, // this much closer to the destination ends a stop prompt
  arrivedMeters: 150, // no stop prompts this close to the destination
  maxBackoff: 4, // each "I'm safe" at the same place doubles the wait, up to this factor
  checkGraceSeconds: 5, // after the server's deadline
  minSecondsBetweenFixes: 5, // the background task and the open app can deliver the same fix
  anomalyAlarmSeconds: 30, // even in Red a route alarm rings before the SOS: a wrong guess is more likely than for a stop
  stationRadiusMeters: 200,
  stationStopMinutes: 15, // waiting for a train is normal
  trafficGraceSeconds: 90, // in a vehicle: one long red light
};

/** A zone without data uses the Yellow timings: neither the slowest nor the fastest. */
const rungFor = (level) => RUNGS[level] || RUNGS.YELLOW;

function distanceMeters(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6371000;
}

/** The steps of a ladder that starts at `start`. */
function plan(start, level, minAlarmSeconds = 0) {
  const base = rungFor(level);
  const r = { ...base, alarmSeconds: Math.max(base.alarmSeconds, minAlarmSeconds) };
  const steps = [];
  for (let n = 1; n <= r.prompts; n += 1) steps.push({ at: start + (n - 1) * r.everySeconds * 1000, kind: 'prompt', n, of: r.prompts });
  let at = start + r.prompts * r.everySeconds * 1000;
  if (r.alarmSeconds) {
    steps.push({ at, kind: 'alarm' });
    at += r.alarmSeconds * 1000;
  }
  steps.push({ at, kind: 'send' });
  return steps;
}

const initialState = () => ({
  journey: null, // { id, destination: {lat,lng} | null }
  stop: null, // { lat, lng, weight, since, outliers, level, safeCount, used }
  active: null, // { kind, level, steps, done, startedAt, checkId?, startDistance?, scheduled }
  quietUntil: 0,
  answeredChecks: [],
});

const newStop = (fix, level) => ({ lat: fix.lat, lng: fix.lng, weight: 1 / fix.accuracy ** 2, since: fix.ts, outliers: 0, level, safeCount: 0, used: false });

function startJourney(state, journey) {
  if (state.journey && state.journey.id === journey.id) return { ...state, journey: { ...state.journey, ...journey } };
  return { ...initialState(), answeredChecks: state.answeredChecks, journey, active: state.active && state.active.kind === 'check' ? state.active : null };
}

const endJourney = (state) => ({ ...state, journey: null, stop: null, quietUntil: 0, active: state.active && state.active.kind === 'check' ? state.active : null });

/**
 * One GPS fix.
 * @param {{ts:number, lat:number, lng:number, accuracy:number, speed?:number}} fix
 * @param {string|null} level zone of this spot
 */
function observe(state, fix, level, cfg = config) {
  if (!state.journey) return state;
  const accuracy = Math.max(fix.accuracy, 5);
  if (!Number.isFinite(accuracy) || accuracy > cfg.maxAccuracyMeters) return state;
  if (state.lastFixAt && fix.ts - state.lastFixAt < cfg.minSecondsBetweenFixes * 1000) return state;
  const f = { ...fix, accuracy };
  const prev = state.stop;
  if (!prev) return { ...state, stop: newStop(f, level), lastFixAt: fix.ts };

  const away = distanceMeters(prev, f) > cfg.stopRadiusMeters + accuracy;
  const fast = Number.isFinite(fix.speed) && fix.speed > cfg.movingSpeed && accuracy < 30;
  let stop;
  if (away || fast) {
    stop = prev.outliers + 1 >= 2 || (away && fast) ? newStop(f, level) : { ...prev, outliers: prev.outliers + 1 };
  } else {
    const w = 1 / accuracy ** 2;
    const total = Math.min(prev.weight + w, 1); // capped, so the anchor can still follow slow drift
    stop = { ...prev, lat: prev.lat + ((f.lat - prev.lat) * w) / total, lng: prev.lng + ((f.lng - prev.lng) * w) / total, weight: total, outliers: 0, level: level || prev.level };
  }

  let { active } = state;
  const dest = state.journey.destination;
  if (active && active.kind === 'stop' && dest && level !== 'RED' && active.level !== 'RED' && stop.since !== prev.since
      && active.startDistance - distanceMeters(f, dest) > cfg.towardMeters) {
    active = null; // on the way again
  }
  return { ...state, stop, active, lastFixAt: fix.ts };
}

/**
 * Advance to `now`.
 * @returns {{state:Object, actions:Array<{kind:'start'|'prompt'|'alarm'|'send', level:string, source:string}>}}
 */
function tick(state, now, cfg = config) {
  const actions = [];
  let next = state;
  const { stop, journey } = state;

  if (!next.active && journey && stop && !stop.used && now >= state.quietUntil) {
    const rung = rungFor(stop.level);
    let wait = rung.stopMinutes * 60000 * Math.min(2 ** stop.safeCount, cfg.maxBackoff);
    if (journey.mode === 'car') wait += cfg.trafficGraceSeconds * 1000;
    const atStation = (journey.stations || []).some(([lat, lng]) => distanceMeters(stop, { lat, lng }) <= cfg.stationRadiusMeters);
    if (atStation && stop.level !== 'RED') wait = Math.max(wait, cfg.stationStopMinutes * 60000);
    const arrived = journey.destination && distanceMeters(stop, journey.destination) <= cfg.arrivedMeters;
    if (!arrived && now - stop.since >= wait) {
      next = {
        ...next,
        active: {
          kind: 'stop', level: stop.level, startedAt: now, steps: plan(now, stop.level), done: 0, scheduled: false,
          startDistance: journey.destination ? distanceMeters(stop, journey.destination) : null,
        },
      };
      actions.push({ kind: 'start', level: stop.level, source: 'stop' });
    }
  }

  let { active } = next;
  if (!active) return { state: next, actions };

  // If the prompts could not be scheduled with the system and we slept past them, the user never saw them:
  // start the ladder again rather than jumping to the SOS.
  if (active.kind !== 'check' && !active.scheduled && active.done > 0 && now - active.steps[active.done].at > 60000) {
    active = { ...active, startedAt: now, steps: plan(now, active.level, active.kind === 'anomaly' ? cfg.anomalyAlarmSeconds : 0), done: 0 };
  }

  let latest = null;
  let done = active.done;
  while (done < active.steps.length && active.steps[done].at <= now) {
    latest = active.steps[done];
    done += 1;
  }
  active = { ...active, done };
  if (latest) actions.push({ ...latest, level: active.level, source: active.kind, reason: active.reason });
  if (latest && latest.kind === 'send') {
    next = { ...next, active: null, stop: next.stop ? { ...next.stop, used: true } : null };
    if (active.checkId) next.answeredChecks = [...next.answeredChecks.slice(-9), active.checkId];
  } else next = { ...next, active };
  return { state: next, actions };
}

/** The journey looks wrong: ask, with the zone's timings. One question at a time. */
function raise(state, now, reason, level, cfg = config) {
  if (!state.journey || state.active || now < state.quietUntil) return state;
  return { ...state, active: { kind: 'anomaly', reason, level: level || null, startedAt: now, steps: plan(now, level, cfg.anomalyAlarmSeconds), done: 0, scheduled: false } };
}

/** The reason went away by itself (back on the route). Not in Red: coming back does not prove the user is fine. */
function clear(state, reason) {
  const { active } = state;
  return active && active.kind === 'anomaly' && active.reason === reason && active.level !== 'RED' ? { ...state, active: null } : state;
}

/** A server "Are you safe?" check is waiting. The phone acts only if its deadline passes without an answer. */
function adoptCheck(state, check, now, cfg = config) {
  if (!check || !check.id || state.answeredChecks.includes(check.id)) return state;
  if (state.active && state.active.checkId === check.id) return state;
  const at = now + ((check.secondsLeft ?? 60) + cfg.checkGraceSeconds) * 1000;
  return {
    ...state,
    active: { kind: 'check', checkId: check.id, level: check.riskLevel || (state.stop && state.stop.level) || null, startedAt: now, steps: [{ at, kind: 'send' }], done: 0, scheduled: true },
  };
}

/** "I'm safe". With `snoozeMinutes`, "I am staying here". */
function answer(state, now, { checkId = null, snoozeMinutes = 0 } = {}) {
  const id = checkId || (state.active && state.active.checkId);
  return {
    ...state,
    active: null,
    quietUntil: snoozeMinutes ? now + snoozeMinutes * 60000 : state.quietUntil,
    stop: state.stop ? { ...state.stop, since: now, safeCount: state.stop.safeCount + 1, used: false } : null,
    answeredChecks: id ? [...state.answeredChecks.slice(-9), id] : state.answeredChecks,
  };
}

/**
 * Should the emergency number be texted too? Only for an automatic SOS, only if the user opted in and typed a number.
 * A manual SOS (and the duress code, which is the user's own action) goes to the contacts only.
 */
function emergencyRecipient({ source, level }, settings) {
  if (source !== 'no_response' || !settings.emergencyTextEnabled || !settings.emergencyNumber) return null;
  if (settings.emergencyRedOnly && level !== 'RED') return null;
  return settings.emergencyNumber;
}

module.exports = { RUNGS, LEVEL_RANK, config, rungFor, plan, distanceMeters, initialState, startJourney, endJourney, observe, tick, raise, clear, adoptCheck, answer, emergencyRecipient };
