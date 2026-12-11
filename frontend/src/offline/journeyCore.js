'use strict';

/**
 * journeyCore: notices when a journey looks wrong (pure; runs on the phone, works offline).
 *
 *   DEVIATION  left the planned route. A CUSUM change detector adds up how far outside the route's corridor the
 *              user is, over time, so GPS noise cancels out and only a lasting departure raises it.
 *   WRONG_WAY  the distance left keeps growing.
 *   OVERDUE    the expected arrival time has passed.
 *   SILENT     no position for a long time.
 *
 * Positions are first smoothed by a Kalman filter (constant velocity), which also rejects a single wild jump.
 * These only ask "are you OK?" (offline/ladderCore.js decides what happens if nobody answers).
 */
const config = {
  corridorMeters: { foot: 60, car: 80 }, // plus the fix's own accuracy
  accelNoise: { foot: 0.6, car: 2.5 }, // m/s², how sharply the movement can change
  maxAccuracyMeters: 100,
  minSecondsBetweenFixes: 5,
  cusumSeconds: 15, // one unit of evidence = this long, one corridor width outside
  cusumAlarm: 3,
  minOffFixes: 3,
  wrongMeters: { foot: 200, car: 400 }, // growth along the route
  wrongMetersNoRoute: { foot: 400, car: 1000 }, // straight-line distance, which grows on honest detours too
  wrongSeconds: 60,
  arrivedMeters: 150,
  overdueGraceSeconds: 120, // the server's own question comes first when there is a network
  silentSeconds: 600,
};

const REASON_TEXT = {
  DEVIATION: 'You have left your planned route.',
  WRONG_WAY: 'You seem to be going the wrong way.',
  OVERDUE: 'You have not arrived by your expected time.',
  SILENT: 'SafeTours has not seen your location for a while.',
};

const EARTH = 6371000;
const RAD = Math.PI / 180;
const toXY = (lat, lng, origin) => [(lng - origin[1]) * RAD * Math.cos(origin[0] * RAD) * EARTH, (lat - origin[0]) * RAD * EARTH];
const toLatLng = (x, y, origin) => [origin[0] + y / EARTH / RAD, origin[1] + x / (EARTH * Math.cos(origin[0] * RAD)) / RAD];
const meters = (a, b) => Math.hypot(...toXY(b[0], b[1], a));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ── Kalman filter: one position+velocity filter per axis ─────────────────────

const axisStart = (z, r) => ({ p: z, v: 0, a: r, b: 0, c: 25 }); // covariance [[a, b], [b, c]]

function axisPredict(s, dt, q) {
  return {
    p: s.p + s.v * dt,
    v: s.v,
    a: s.a + 2 * dt * s.b + dt * dt * s.c + (q * dt ** 4) / 4,
    b: s.b + dt * s.c + (q * dt ** 3) / 2,
    c: s.c + q * dt * dt,
  };
}

function axisUpdate(s, z, r) {
  const k = s.a / (s.a + r);
  const g = s.b / (s.a + r);
  const err = z - s.p;
  return { p: s.p + k * err, v: s.v + g * err, a: (1 - k) * s.a, b: (1 - k) * s.b, c: s.c - g * s.b };
}

/** Smooths one fix. A single impossible jump is ignored; a second one in a row restarts the filter there. */
function smooth(kf, fix, mode, cfg = config) {
  const accuracy = Math.max(fix.accuracy, 5);
  const r = accuracy ** 2;
  const restart = () => ({ origin: [fix.lat, fix.lng], x: axisStart(0, r), y: axisStart(0, r), ts: fix.ts, jumps: 0 });
  if (!kf || fix.ts - kf.ts > 120000) return restart();
  const dt = Math.max(0.1, (fix.ts - kf.ts) / 1000);
  const q = cfg.accelNoise[mode] ** 2;
  // over long gaps acceleration noise is applied for a few seconds only, or the filter would forget everything
  const noise = q * Math.min(1, (5 / dt) ** 2);
  const x = axisPredict(kf.x, dt, noise);
  const y = axisPredict(kf.y, dt, noise);
  const [zx, zy] = toXY(fix.lat, fix.lng, kf.origin);
  const surprise = (zx - x.p) ** 2 / (x.a + r) + (zy - y.p) ** 2 / (y.a + r);
  if (surprise > 25) return kf.jumps ? restart() : { ...kf, jumps: 1 };
  return { origin: kf.origin, x: axisUpdate(x, zx, r), y: axisUpdate(y, zy, r), ts: fix.ts, jumps: 0 };
}

const positionOf = (kf) => toLatLng(kf.x.p, kf.y.p, kf.origin);

// ── the route ───────────────────────────────────────────────────────────────

/**
 * The nearest point of the route. Where the route passes the same spot twice, the pass closest to the progress
 * already made wins.
 * @returns {{distance:number, progress:number, length:number}}
 */
function matchRoute(path, point, lastProgress = 0) {
  let travelled = 0;
  const hits = [];
  for (let i = 1; i < path.length; i += 1) {
    const [bx, by] = toXY(path[i][0], path[i][1], path[i - 1]);
    const [px, py] = toXY(point[0], point[1], path[i - 1]);
    const len2 = bx * bx + by * by;
    const t = len2 ? clamp((px * bx + py * by) / len2, 0, 1) : 0;
    const len = Math.sqrt(len2);
    hits.push({ distance: Math.hypot(px - t * bx, py - t * by), progress: travelled + t * len });
    travelled += len;
  }
  const nearest = Math.min(...hits.map((h) => h.distance));
  const best = hits.filter((h) => h.distance <= nearest + 20)
    .reduce((a, b) => (Math.abs(b.progress - lastProgress) < Math.abs(a.progress - lastProgress) ? b : a));
  return { ...best, length: travelled };
}

/** Douglas-Peucker: fewer points, never further than `tolerance` metres from the original. */
function simplify(path, tolerance = 10) {
  if (path.length < 3) return path;
  const keep = new Array(path.length).fill(false);
  keep[0] = true;
  keep[path.length - 1] = true;
  const stack = [[0, path.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let far = 0;
    let at = 0;
    for (let i = a + 1; i < b; i += 1) {
      const d = matchRoute([path[a], path[b]], path[i]).distance;
      if (d > far) {
        far = d;
        at = i;
      }
    }
    if (far > tolerance) {
      keep[at] = true;
      stack.push([a, at], [at, b]);
    }
  }
  return path.filter((_, i) => keep[i]);
}

// ── the journey ─────────────────────────────────────────────────────────────

const initialTrip = () => ({
  kf: null, progress: 0, off: 0, offFixes: 0, onFixes: 0, deviated: false,
  best: null, wrongSince: null, wrongFixes: 0, arrived: false, overdueFor: null, lastFixAt: null, silent: false,
});

/**
 * One GPS fix.
 * @param {{path?:Array<[number,number]>, mode?:string, destination?:{lat:number,lng:number}|null}} journey
 *   path = the chosen road route; leave it out when only a straight-line estimate exists
 * @returns {{state:Object, events:string[]}} events: DEVIATION, BACK_ON_ROUTE, WRONG_WAY
 */
function observe(trip, fix, journey, cfg = config) {
  const state = trip || initialTrip();
  if (!Number.isFinite(fix.accuracy) || fix.accuracy > cfg.maxAccuracyMeters) return { state, events: [] };
  if (state.lastFixAt && fix.ts - state.lastFixAt < cfg.minSecondsBetweenFixes * 1000) return { state, events: [] };

  const mode = journey.mode === 'car' ? 'car' : 'foot';
  const kf = smooth(state.kf, fix, mode, cfg);
  const next = { ...state, kf, lastFixAt: fix.ts, silent: false };
  if (kf.jumps) return { state: next, events: [] };

  const events = [];
  const here = positionOf(kf);
  const dest = journey.destination;
  const toGo = dest ? meters(here, [dest.lat, dest.lng]) : null;
  if (toGo !== null && toGo <= cfg.arrivedMeters) return { state: { ...next, arrived: true, deviated: false, off: 0, best: null }, events };

  const path = journey.path && journey.path.length > 1 ? journey.path : null;
  let remaining = path ? null : toGo;
  if (path) {
    const hit = matchRoute(path, here, state.progress);
    const width = cfg.corridorMeters[mode];
    const corridor = width + Math.min(fix.accuracy, 50);
    const dt = state.lastFixAt ? Math.min((fix.ts - state.lastFixAt) / 1000, 30) : 0;
    const outside = hit.distance > corridor;
    next.off = clamp(state.off + (clamp((hit.distance - corridor) / width, -1, 1) * dt) / cfg.cusumSeconds, 0, cfg.cusumAlarm + 1);
    next.offFixes = outside ? state.offFixes + 1 : 0;
    next.onFixes = outside ? 0 : state.onFixes + 1;
    if (!outside) {
      next.progress = hit.progress;
      remaining = hit.length - hit.progress;
    }
    if (!state.deviated && next.off >= cfg.cusumAlarm && next.offFixes >= cfg.minOffFixes) {
      next.deviated = true;
      events.push('DEVIATION');
    } else if (next.onFixes >= 2) {
      next.off = 0;
      if (state.deviated) {
        next.deviated = false;
        events.push('BACK_ON_ROUTE');
      }
    }
  }

  if (remaining !== null && !next.deviated) {
    const limit = (path ? cfg.wrongMeters : cfg.wrongMetersNoRoute)[mode];
    next.best = state.best === null ? remaining : Math.min(state.best, remaining);
    if (remaining - next.best > limit) {
      next.wrongSince = state.wrongSince || fix.ts;
      next.wrongFixes = state.wrongFixes + 1;
      if (next.wrongFixes >= 3 && fix.ts - next.wrongSince >= cfg.wrongSeconds * 1000) {
        events.push('WRONG_WAY');
        Object.assign(next, { best: remaining, wrongSince: null, wrongFixes: 0 }); // again only after as much more
      }
    } else Object.assign(next, { wrongSince: null, wrongFixes: 0 });
  }
  return { state: next, events };
}

const nearAny = (point, places, radius) => (places || []).some((p) => meters(point, p) <= radius);

/**
 * Things that happen without a new fix.
 * @param {{eta?:number|null, stations?:Array<[number,number]>}} journey
 * @returns {{state:Object, events:string[]}} events: OVERDUE, SILENT
 */
function tick(trip, journey, now, cfg = config) {
  const state = trip || initialTrip();
  const events = [];
  let next = state;
  if (journey.eta && !state.arrived && state.overdueFor !== journey.eta && now >= journey.eta + cfg.overdueGraceSeconds * 1000) {
    next = { ...next, overdueFor: journey.eta };
    events.push('OVERDUE');
  }
  // A station is where trains go underground and GPS stops; silence after one is expected.
  if (state.lastFixAt && !state.silent && !state.arrived && now - state.lastFixAt >= cfg.silentSeconds * 1000) {
    next = { ...next, silent: true };
    if (!(state.kf && nearAny(positionOf(state.kf), journey.stations, 300))) events.push('SILENT');
  }
  return { state: next, events };
}

/** The user said they are fine: do not ask about the same thing again. */
function acknowledge(trip, reason, journey = {}) {
  if (!trip) return trip;
  if (reason === 'WRONG_WAY') return { ...trip, best: null, wrongSince: null, wrongFixes: 0 };
  if (reason === 'OVERDUE') return { ...trip, overdueFor: journey.eta || trip.overdueFor };
  return trip; // DEVIATION stays set until back on the route; SILENT until a position arrives
}

module.exports = { config, REASON_TEXT, smooth, positionOf, matchRoute, simplify, initialTrip, observe, tick, acknowledge };
