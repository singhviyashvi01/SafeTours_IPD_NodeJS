'use strict';

/**
 * Compares zone notifications on simulated walks with noisy GPS: "colour of the hexagon under the GPS dot"
 * against offline/zoneCore.js. The city and the GPS error are made up, so this measures the filtering method,
 * not real-world accuracy.   node scripts/simulate-zones.js [firstSeed] [walks]
 */
const h3 = require('h3-js');
const core = require('../src/offline/zoneCore');

const CUTS = [30, 55, 75];
const ORIGIN = { lat: 19.076, lng: 72.8777 };
const M_LAT = 111320;
const M_LNG = M_LAT * Math.cos((ORIGIN.lat * Math.PI) / 180);
const STEP_S = 15;
const STEPS = 160; // 40 minutes
const SPEED = 1.3; // m/s

function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.normal = () => Math.sqrt(-2 * Math.log(next() || 1e-12)) * Math.cos(2 * Math.PI * next());
  return next;
}

/** A smooth risk field (a few hot and calm spots) with a little noise per hexagon. */
function city(rand) {
  const spots = Array.from({ length: 14 }, () => ({ x: (rand() - 0.5) * 4000, y: (rand() - 0.5) * 4000, r: 250 + rand() * 500, a: -30 + rand() * 85 }));
  const cache = new Map();
  return (cell) => {
    if (!cache.has(cell)) {
      const [lat, lng] = h3.cellToLatLng(cell);
      const x = (lng - ORIGIN.lng) * M_LNG;
      const y = (lat - ORIGIN.lat) * M_LAT;
      const s = spots.reduce((v, p) => v + p.a * Math.exp(-((x - p.x) ** 2 + (y - p.y) ** 2) / (2 * p.r ** 2)), 42);
      const noise = random([...cell].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619), 2166136261)).normal();
      cache.set(cell, Math.max(0, Math.min(100, s + 4 * noise)));
    }
    return cache.get(cell);
  };
}

function walk(rand) {
  let x = (rand() - 0.5) * 1500;
  let y = (rand() - 0.5) * 1500;
  let heading = rand() * 2 * Math.PI;
  let ex = 0;
  let ey = 0;
  let accuracy = 25;
  const readings = [];
  for (let i = 0; i < STEPS; i += 1) {
    heading += rand.normal() * 0.35;
    x += Math.sin(heading) * SPEED * STEP_S;
    y += Math.cos(heading) * SPEED * STEP_S;
    accuracy = Math.max(8, Math.min(80, accuracy + rand.normal() * 8)); // the reported 68 % radius drifts
    const sigma = accuracy / 1.51;
    ex = 0.6 * ex + 0.8 * rand.normal() * sigma; // GPS error is correlated from one fix to the next
    ey = 0.6 * ey + 0.8 * rand.normal() * sigma;
    readings.push({
      ts: 1.7e12 + i * STEP_S * 1000,
      accuracy,
      truth: { lat: ORIGIN.lat + y / M_LAT, lng: ORIGIN.lng + x / M_LNG },
      gps: { lat: ORIGIN.lat + (y + ey) / M_LAT, lng: ORIGIN.lng + (x + ex) / M_LNG },
    });
  }
  return readings;
}

const rank = (level) => core.LEVELS.indexOf(level);

const methods = {
  'hexagon under the dot': () => {
    let level = null;
    return (r, scoreOf) => {
      const now = core.levelOfScore(scoreOf(h3.latLngToCell(r.gps.lat, r.gps.lng, 9)), CUTS);
      const entered = now !== level ? now : null;
      level = now;
      return { entered, level };
    };
  },
  'zoneCore filter': () => {
    let state = core.initialState();
    return (r, scoreOf) => {
      const obs = core.observe(core.positionBelief(r.gps.lat, r.gps.lng, r.accuracy, h3), scoreOf, CUTS);
      const out = core.step(state, { ts: r.ts, ...obs });
      state = out.state;
      return { entered: out.entered, level: state.level };
    };
  },
};

function evaluate(first = 1000, walks = 300) {
  const table = {};
  for (const [name, make] of Object.entries(methods)) {
    const t = { changes: 0, alerts: 0, wrongAlerts: 0, stretches: 0, missed: 0, delay: 0, caught: 0 };
    for (let seed = first; seed < first + walks; seed += 1) {
      const rand = random(seed);
      const scoreOf = city(rand);
      const path = walk(rand);
      const truth = path.map((r) => rank(core.levelOfScore(scoreOf(h3.latLngToCell(r.truth.lat, r.truth.lng, 9)), CUTS)));
      const method = make();
      let policy = core.initialState();
      const told = path.map((r, i) => {
        const out = method(r, scoreOf);
        if (out.entered) {
          t.changes += 1;
          const d = core.decideNotify(policy, out.entered, r.ts);
          policy = d.state;
          if (d.notify) {
            t.alerts += 1;
            // wrong: the user was not in that zone now or in the last 45 s
            if (!truth.slice(Math.max(0, i - 3), i + 1).includes(rank(out.entered))) t.wrongAlerts += 1;
          }
        }
        return out.level === null ? -1 : rank(out.level);
      });
      // real stretches of at least 1 minute in Orange or Red, entered from below
      for (let i = 1; i < path.length; i += 1) {
        if (truth[i] >= 2 && truth[i - 1] < 2) {
          let end = i;
          while (end + 1 < path.length && truth[end + 1] >= 2) end += 1;
          if (end - i + 1 < 4) continue;
          t.stretches += 1;
          const hit = told.slice(i, end + 3).findIndex((level) => level >= 2);
          if (hit < 0) t.missed += 1;
          else { t.caught += 1; t.delay += hit * STEP_S; }
        }
      }
    }
    table[name] = {
      'zone changes per walk': (t.changes / walks).toFixed(1),
      'notifications per walk': (t.alerts / walks).toFixed(1),
      'wrong notifications': `${((100 * t.wrongAlerts) / t.alerts).toFixed(1)}%`,
      'Orange/Red stretches missed': `${((100 * t.missed) / t.stretches).toFixed(1)}%`,
      'average delay': `${(t.delay / t.caught).toFixed(0)} s`,
    };
  }
  return table;
}

if (require.main === module) {
  const first = Number(process.argv[2]) || 1000;
  const walks = Number(process.argv[3]) || 300;
  console.log(`${walks} simulated walks of 40 minutes (seeds from ${first})`);
  console.table(evaluate(first, walks));
}
module.exports = { evaluate };
