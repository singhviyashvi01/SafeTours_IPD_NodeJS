'use strict';

/**
 * zoneCore: which zone is the user in, and is it worth telling them? Pure; H3 functions are passed in.
 *
 * Why not "the zone of the hexagon under the GPS dot": a res 9 hexagon is about 300 m wide and a city GPS fix is
 * often 30-80 m off, so the dot jumps across borders and would notify again and again. Instead:
 *
 *   1. OBSERVE  spread the fix over its error circle (a 2-D Gaussian sampled at 25 points). Each point gives the
 *               score of its hexagon, turned into a SOFT zone membership (a score of 55.5 is nearly as much
 *               Yellow as Orange).
 *   2. FILTER   a hidden Markov model over the four zones: the previous belief, relaxed by the time that passed,
 *               multiplied by the new observation.
 *   3. DECIDE   asymmetric: moving UP needs P(this zone or worse) >= enterUp; moving DOWN needs
 *               P(this zone or better) >= enterDown (higher: a false "you are safer now" costs more than a late
 *               one).
 *   4. POLICY   a cooldown per zone, and Green is announced only the first time unless asked for.
 *
 * A hexagon with no cached score is "no data": it adds no evidence and is never counted as Green.
 * Nothing here starts, delays or cancels an SOS or a safety check.
 */

const LEVELS = ['GREEN', 'YELLOW', 'ORANGE', 'RED'];

// The last five numbers were chosen on simulated walks (scripts/simulate-zones.js), not on real ones.
const config = {
  maxAccuracyMeters: 100, // readings less accurate than this are ignored
  minSigmaMeters: 6,
  softScoreWidth: 2, // score points over which one zone fades into the next
  stayTimeConstantSeconds: 60, // how quickly an old belief loses its weight
  outlierFloor: 0.25, // doubt in any one reading, so a single GPS jump cannot change the zone
  enterUp: 0.45, // leans cautious: near even odds of a worse zone is worth saying
  enterDown: 0.85,
  confirmReadings: 1, // the filter itself needs two agreeing readings for a big change
  minCoverage: 0.5, // share of the error circle that must have cached data
  gapResetSeconds: 600,
  minSecondsBetweenReadings: 5, // the app and the background task can deliver the same fix twice
  cooldownMinutes: { GREEN: 30, YELLOW: 20, ORANGE: 15, RED: 5 },
};

/** Score cut points [30, 55, 75] from the client config thresholds [{level, min}]. */
const cutsFrom = (thresholds) => thresholds.slice(1).map((t) => Math.round((t.min - 0.01) * 100) / 100);

const logistic = (x) => 1 / (1 + Math.exp(-x));

/** Soft membership of a score in the four zones (sums to 1). */
function membership(score, cuts, width = config.softScoreWidth) {
  const above = cuts.map((c) => logistic((score - c) / width)); // P(above each cut), non-increasing
  return [1 - above[0], above[0] - above[1], above[1] - above[2], above[2]];
}

// Annuli of a 2-D Gaussian: [radius in sigmas, probability mass of the ring it stands for].
const RINGS = [[0, 0.0769], [0.8, 0.4364], [1.6, 0.3514], [2.4, 0.1353]];
const DIRECTIONS = 8;

/** Points covering the GPS error circle, mapped to hexagons: Map(h3 -> probability the user is in it). */
function positionBelief(lat, lng, accuracy, h3, cfg = config) {
  // a reported accuracy is the 68 % radius, which for a 2-D Gaussian is 1.51 sigma
  const sigma = Math.max(Number(accuracy) || 0, cfg.minSigmaMeters) / 1.51;
  const perDegLat = 111320;
  const perDegLng = perDegLat * Math.cos((lat * Math.PI) / 180);
  const out = new Map();
  for (const [r, mass] of RINGS) {
    const n = r === 0 ? 1 : DIRECTIONS;
    for (let i = 0; i < n; i += 1) {
      const a = (2 * Math.PI * i) / n;
      const cell = h3.latLngToCell(lat + (r * sigma * Math.cos(a)) / perDegLat, lng + (r * sigma * Math.sin(a)) / perDegLng, 9);
      out.set(cell, (out.get(cell) || 0) + mass / n);
    }
  }
  return out;
}

/**
 * @param {Map<string, number>} belief  from positionBelief
 * @param {(h3:string)=>number|null} scoreOf
 * @returns {{likelihood:number[], coverage:number, score:number|null}} score = expected score over the known part
 */
function observe(belief, scoreOf, cuts, cfg = config) {
  const sum = [0, 0, 0, 0];
  let known = 0;
  let total = 0;
  let scoreSum = 0;
  for (const [cell, p] of belief) {
    total += p;
    const score = scoreOf(cell);
    if (score === null || score === undefined || Number.isNaN(score)) continue;
    known += p;
    scoreSum += p * score;
    membership(score, cuts, cfg.softScoreWidth).forEach((m, i) => { sum[i] += p * m; });
  }
  const coverage = total ? known / total : 0;
  return {
    likelihood: sum.map((v) => (known ? v / known : 0.25) * (1 - cfg.outlierFloor) + cfg.outlierFloor / 4),
    coverage,
    score: known ? scoreSum / known : null,
  };
}

const UNIFORM = [0.25, 0.25, 0.25, 0.25];
const normalise = (v) => {
  const s = v.reduce((a, b) => a + b, 0);
  return s > 0 ? v.map((x) => x / s) : UNIFORM.slice();
};

/** The belief after `seconds` with no observation: neighbouring zones are likelier next than distant ones. */
function predict(belief, seconds, cfg = config) {
  const stay = Math.exp(-Math.max(0, seconds) / cfg.stayTimeConstantSeconds);
  const next = [0, 0, 0, 0];
  belief.forEach((p, i) => {
    const jump = LEVELS.map((_, j) => (i === j ? 0 : Math.exp(-Math.abs(i - j))));
    const z = jump.reduce((a, b) => a + b, 0);
    next.forEach((_, j) => { next[j] += p * (i === j ? stay : ((1 - stay) * jump[j]) / z); });
  });
  return next;
}

const initialState = () => ({ belief: UNIFORM.slice(), level: null, pending: null, lastTs: null, lastNotified: {}, greenIntroduced: false });

function candidate(belief, level, cfg) {
  const atLeast = (i) => belief.slice(i).reduce((a, b) => a + b, 0);
  const atMost = (i) => belief.slice(0, i + 1).reduce((a, b) => a + b, 0);
  const best = belief.indexOf(Math.max(...belief));
  if (level === null) return belief[best] >= cfg.enterUp ? best : null;
  for (let i = 3; i > level; i -= 1) if (atLeast(i) >= cfg.enterUp) return i;
  for (let i = 0; i < level; i += 1) if (atMost(i) >= cfg.enterDown) return i;
  return null;
}

/**
 * One reading.
 * @param {Object} state  initialState()
 * @param {{ts:number, likelihood:number[], coverage:number}} obs
 * @returns {{state:Object, entered:string|null, from:string|null, noData:boolean}}
 */
function step(state, obs, cfg = config) {
  if (state.lastTs !== null && obs.ts - state.lastTs < cfg.minSecondsBetweenReadings * 1000) return { state, entered: null, from: null, noData: false };
  const seconds = state.lastTs === null ? cfg.gapResetSeconds : (obs.ts - state.lastTs) / 1000;
  const gap = seconds >= cfg.gapResetSeconds;
  if (obs.coverage < cfg.minCoverage) return { state: { ...state, pending: null }, entered: null, from: null, noData: true };

  // After a long silence we know nothing: forget the zone, so arriving somewhere is announced again.
  const current = gap || state.level === null ? null : LEVELS.indexOf(state.level);
  const prior = gap ? UNIFORM : predict(state.belief, seconds, cfg);
  const belief = normalise(prior.map((p, i) => p * obs.likelihood[i]));

  const next = { ...state, belief, lastTs: obs.ts, level: current === null ? null : state.level };
  const want = candidate(belief, current, cfg);
  if (want === null) return { state: { ...next, pending: null }, entered: null, from: null, noData: false };

  const count = state.pending && state.pending.level === want && !gap ? state.pending.count + 1 : 1;
  // the first zone after a start or a gap is told at once
  if (count < (current === null ? 1 : cfg.confirmReadings)) {
    return { state: { ...next, pending: { level: want, count } }, entered: null, from: null, noData: false };
  }
  return { state: { ...next, level: LEVELS[want], pending: null }, entered: LEVELS[want], from: current === null ? null : state.level, noData: false };
}

/** Should entering `level` make a notification now? Returns the updated state with it. */
function decideNotify(state, level, ts, { announceGreen = false } = {}, cfg = config) {
  if (level === 'GREEN' && state.greenIntroduced && !announceGreen) return { state, notify: false, why: 'green-is-quiet' };
  const last = state.lastNotified[level];
  if (last !== undefined && ts - last < cfg.cooldownMinutes[level] * 60000) return { state, notify: false, why: 'cooldown' };
  return {
    state: { ...state, lastNotified: { ...state.lastNotified, [level]: ts }, greenIntroduced: state.greenIntroduced || level === 'GREEN' },
    notify: true,
    why: null,
  };
}

// ── what to say ─────────────────────────────────────────────────────────────

const SECTORS = ['north', 'east', 'south', 'west'];
const levelOfScore = (score, cuts) => LEVELS[cuts.filter((c) => score > c).length];
const title = (level) => level.charAt(0) + level.slice(1).toLowerCase();

/**
 * The zone in each compass direction, out to `rings` hexagons (about 300 m each). Uses the upper quartile of a
 * sector, not its maximum, so one odd hexagon does not paint a whole direction Red.
 * @returns {Array<{direction:string, level:string}>} only sectors with at least 3 known hexagons
 */
function surroundings(lat, lng, scoreOf, cuts, h3, rings = 3) {
  const here = h3.latLngToCell(lat, lng, 9);
  const buckets = SECTORS.map(() => []);
  const east = Math.cos((lat * Math.PI) / 180);
  for (const cell of h3.gridDisk(here, rings)) {
    if (cell === here) continue;
    const score = scoreOf(cell);
    if (score === null || score === undefined) continue;
    const [cLat, cLng] = h3.cellToLatLng(cell);
    const bearing = (Math.atan2((cLng - lng) * east, cLat - lat) * 180) / Math.PI; // 0 = north, 90 = east
    buckets[Math.round((bearing + 360) / 90) % 4].push(score);
  }
  return SECTORS.map((direction, i) => {
    const scores = buckets[i].sort((a, b) => a - b);
    if (scores.length < 3) return null;
    return { direction, level: levelOfScore(scores[Math.ceil(0.75 * scores.length) - 1], cuts) };
  }).filter(Boolean);
}

function aroundText(sectors, level) {
  const different = sectors.filter((s) => s.level !== level).sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level));
  if (!different.length) return '';
  return `Around: ${different.map((s) => `${s.direction} ${title(s.level)}`).join(', ')}.`;
}

const FACTOR_TEXT = { crime: 'crime history', weather: 'weather', crowd: 'crowd conditions', community: 'community reports', news: 'news alerts', infra: 'few police or hospitals nearby', time: 'time of day' };

/** The main reason: the server's own sentence when the data is recent, else the biggest factor. */
function reasonText({ reason, topFactor, ageMs, night }) {
  const fresh = ageMs < 3600 * 1000;
  if (reason && fresh && (night || !/night/i.test(reason))) return reason;
  return FACTOR_TEXT[topFactor] ? `Mainly ${FACTOR_TEXT[topFactor]}` : '';
}

const ADVICE = { RED: 'Leave if you can and keep your phone ready.', ORANGE: 'Stay alert and prefer busy, lit streets.', YELLOW: 'Take normal care.', GREEN: 'No special concern.' };
const sentence = (s) => (s && !/[.!?]$/.test(s) ? `${s}.` : s);

/**
 * @param {{level:string, score:number|null, reason?:string, sectors?:Array, help?:Array<{label:string, name?:string, distance:string}>, ageText?:string}} p
 */
function zoneMessage({ level, score, reason = '', sectors = [], help = [], ageText = '' }) {
  const nearest = help.map((h) => `${h.label} ${h.distance}${h.name ? ` (${h.name})` : ''}`).join(', ');
  return {
    title: `${title(level)} zone${score === null || score === undefined ? '' : ` · risk ${Math.round(score)}/100`}`,
    body: [level === 'GREEN' ? '' : sentence(reason), ADVICE[level], aroundText(sectors, level), nearest && `Nearest: ${nearest}.`, ageText && `Saved data from ${ageText}.`]
      .filter(Boolean)
      .join(' '),
  };
}

// ── native geofences around Red areas ───────────────────────────────────────

/**
 * Operating systems watch only a limited number of circles (Android 100, iOS 20), while a Red area can be many
 * hexagons. Greedy set cover: repeatedly take the circle (a Red hexagon plus its neighbours) that covers the
 * most still-uncovered Red hexagons per distance from the user.
 */
function pickFences(redCells, here, h3, { max = 20, radiusM = 350 } = {}) {
  const uncovered = new Set(redCells);
  const km = (cell) => {
    const [lat, lng] = h3.cellToLatLng(cell);
    return Math.hypot((lat - here.lat) * 111.32, (lng - here.lng) * 111.32 * Math.cos((here.lat * Math.PI) / 180));
  };
  const candidates = redCells.map((cell) => ({ cell, covers: h3.gridDisk(cell, 1), km: km(cell) }));
  const fences = [];
  while (uncovered.size && fences.length < max) {
    let best = null;
    let bestValue = 0;
    for (const c of candidates) {
      const gain = c.covers.reduce((n, x) => n + (uncovered.has(x) ? 1 : 0), 0);
      const value = gain / (1 + c.km);
      if (value > bestValue) { best = c; bestValue = value; }
    }
    if (!best) break;
    best.covers.forEach((x) => uncovered.delete(x));
    const [latitude, longitude] = h3.cellToLatLng(best.cell);
    fences.push({ identifier: `red:${best.cell}`, latitude, longitude, radius: radiusM });
  }
  return fences;
}

module.exports = {
  LEVELS, config, cutsFrom, membership, positionBelief, observe, predict, initialState, step, decideNotify,
  surroundings, aroundText, reasonText, zoneMessage, pickFences, levelOfScore,
};
