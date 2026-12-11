/**
 * Shows safe routing with a PRETEND danger patch on the middle of the fastest road (real openrouteservice calls,
 * fake risk scores, no database). Run from backend/:  node scripts/demo-safe-routes.js
 */
require('dotenv').config({ quiet: true });
const h3 = require('h3-js');
const cellRisk = require('../src/services/risk/cellRisk.service');

let danger = [];
cellRisk.getCellsRisk = async (cells) => cells.map((h3Index) => {
  const bad = danger.includes(h3Index);
  return { h3Index, result: { totalRisk: bad ? 85 : 20, level: bad ? 'RED' : 'GREEN' } };
});
const places = require('../src/services/places/placesService');

const from = { lat: 19.0544, lng: 72.8402 }; // Bandra station
const to = { lat: 19.1075, lng: 72.8263 }; // Juhu

(async () => {
  for (const mode of ['foot', 'car']) {
    danger = [];
    const calm = await places.route(from, to, mode);
    if (calm.source !== 'openrouteservice') throw new Error('No road route: check ORS_API_KEY and the network.');
    const mid = calm.path[Math.floor(calm.path.length / 2)];
    danger = h3.gridDisk(h3.latLngToCell(mid[0], mid[1], 9), 2);
    const result = await places.route({ ...from, lat: from.lat + 0.0003 }, to, mode); // a new request, not the cached one
    console.log(`\n${mode === 'foot' ? 'Walking' : 'Driving'}, pretend red patch on the fastest road (${result.candidatesCompared} routes compared)`);
    for (const o of result.options) {
      console.log(`  ${o.labels.join(' + ').padEnd(28)} ${(o.distanceMeters / 1000).toFixed(1)} km  ${Math.round(o.durationSeconds / 60)} min  worst ${o.risk.worstLevel.padEnd(6)} ${o.lessRiskPercent}% less risk`);
    }
  }
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
