const axios = require('axios');
const h3 = require('h3-js');
const riskCfg = require('../../config/risk.config');
const cellRisk = require('../risk/cellRisk.service');
const { samplePath, straightLine, summariseRisk } = require('./routeCore');
const safeRoute = require('./safeRoute');
const { haversineMeters } = require('../../config/region.config');
const ApiError = require('../../utils/apiError');
const logger = require('../../utils/logger');

const LEVEL_ORDER = riskCfg.thresholds.map((t) => t.level);
const MAX_ROUTE_CELLS = 500;
const ORS_PROFILE = { foot: 'foot-walking', car: 'driving-car' };

// openrouteservice's public limits: alternatives up to 100 km, avoided area up to 200 km² and 20 km across.
const ALTERNATIVES_MAX_METERS = 60000; // straight-line; the road is longer
const AVOID_MAX_CELLS = 400; // about 40 km² of res-9 hexagons
const AVOID_MAX_METERS = 100000;
const MAX_PROVIDER_CALLS = 3; // per route request, to stay inside the free quota
const SEARCH_BUDGET_MS = 12000; // after this, answer with what we have
const ARRIVAL_BUCKET_MS = 30 * 60 * 1000; // a hexagon reached later is scored for that time
const CACHE_MS = 60000;
const STATION_RADIUS_METERS = 200;
const cache = new Map();

/** Place suggestions from Geoapify, biased towards where the user is. 503 tells the app to use the phone's geocoder. */
async function search(text, { lat, lng } = {}) {
  const apiKey = process.env.GEOAPIFY_API_KEY;
  if (!apiKey) throw new ApiError(503, 'Place search is not configured on the server.');

  let response;
  try {
    response = await axios.get('https://api.geoapify.com/v1/geocode/autocomplete', {
      params: {
        text,
        limit: 6,
        format: 'json',
        ...(Number.isFinite(lat) && Number.isFinite(lng) ? { bias: `proximity:${lng},${lat}` } : {}),
        apiKey,
      },
      timeout: 8000,
    });
  } catch (error) {
    logger.warn(`[places] search failed: ${error.message}`);
    throw new ApiError(503, 'Place search is unavailable right now.');
  }

  return (response.data?.results || [])
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon))
    .map((r) => ({
      name: r.name || r.address_line1 || r.formatted,
      address: r.formatted || r.address_line2 || '',
      latitude: r.lat,
      longitude: r.lon,
    }));
}

function toRoute(feature) {
  const coordinates = feature?.geometry?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
  const summary = feature.properties?.summary || {};
  const steps = (feature.properties?.segments || [])
    .flatMap((s) => s.steps || [])
    .filter((s) => Array.isArray(s.way_points))
    .map((s) => ({ from: s.way_points[0], to: s.way_points[1], seconds: s.duration }));
  return {
    source: 'openrouteservice',
    path: coordinates.map(([lng, lat]) => [lat, lng]),
    distanceMeters: Math.round(summary.distance || 0),
    durationSeconds: Math.round(summary.duration || 0),
    steps,
  };
}

/** Routes from the provider; [] when it cannot answer. */
async function fetchRoutes(from, to, mode, extra = {}) {
  const apiKey = process.env.ORS_API_KEY;
  if (!apiKey) return [];
  try {
    const response = await axios.post(
      `https://api.heigit.org/openrouteservice/v2/directions/${ORS_PROFILE[mode]}/geojson`,
      // never by ferry: a short trip near the harbour could otherwise come back as a long boat-and-road tour
      { coordinates: [[from.lng, from.lat], [to.lng, to.lat]], ...extra, options: { avoid_features: ['ferries'], ...extra.options } },
      { headers: { Authorization: apiKey, 'Content-Type': 'application/json' }, timeout: 8000 }
    );
    return (response.data?.features || []).map(toRoute).filter(Boolean);
  } catch (error) {
    // never log the request: its headers carry the API key
    logger.warn(`[places] routing failed: ${error.response ? `HTTP ${error.response.status}` : error.code || error.message}`);
    return [];
  }
}

/**
 * A route between two points plus the risk of the cells it crosses. When no routing provider answers, the result is a
 * straight line with source 'straight-line', so the app can say that it is not a road route.
 */
async function simpleRoute(from, to, mode) {
  const found = (await fetchRoutes(from, to, mode))[0];
  const { steps, ...result } = found || straightLine(from, to, mode);

  const cells = [...new Set(samplePath(result.path).map(([lat, lng]) => h3.latLngToCell(lat, lng, cellRisk.H3_RESOLUTION)))];
  const evaluated = await cellRisk.getCellsRisk(cells.slice(0, MAX_ROUTE_CELLS));

  return {
    ...result,
    mode,
    risk: {
      ...summariseRisk(evaluated.map(({ result: r }) => ({ level: r.level })), LEVEL_ORDER),
      truncated: cells.length > MAX_ROUTE_CELLS,
    },
  };
}

const cellAt = (lat, lng) => h3.latLngToCell(lat, lng, cellRisk.H3_RESOLUTION);

/** Scores the cells of new candidates, each for the time the traveller would be there. */
async function scoreRoutes(routes, known, now) {
  const arrival = new Map(); // cell -> seconds from departure (earliest)
  for (const r of routes) {
    let seconds = 0;
    for (const e of safeRoute.edgesOf(r)) {
      const cell = cellAt((e.a[0] + e.b[0]) / 2, (e.a[1] + e.b[1]) / 2);
      if (!known.has(cell) && !(arrival.get(cell) <= seconds)) arrival.set(cell, seconds);
      seconds += e.seconds;
    }
  }
  const buckets = new Map();
  for (const [cell, seconds] of [...arrival].slice(0, MAX_ROUTE_CELLS * 4)) {
    const bucket = Math.round((seconds * 1000) / ARRIVAL_BUCKET_MS);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(cell);
  }
  await Promise.all([...buckets].map(async ([bucket, cells]) => {
    const evaluated = await cellRisk.getCellsRisk(cells, { now: new Date(now.getTime() + bucket * ARRIVAL_BUCKET_MS) });
    for (const { h3Index, result } of evaluated) known.set(h3Index, { score: result.totalRisk, level: result.level });
  }));
}

/** The dangerous cells to ask the provider to go around. Never the ones the journey starts or ends in. */
function cellsToAvoid(known, from, to) {
  const keep = new Set([...h3.gridDisk(cellAt(from.lat, from.lng), 1), ...h3.gridDisk(cellAt(to.lat, to.lng), 1)]);
  return [...known]
    .filter(([cell, r]) => riskCfg.dangerLevels.includes(r.level) && !keep.has(cell))
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, AVOID_MAX_CELLS)
    .map(([cell]) => cell);
}

const avoiding = (cells) => ({ options: { avoid_polygons: { type: 'MultiPolygon', coordinates: h3.cellsToMultiPolygon(cells, true) } } });

/** Candidates: the provider's alternatives, then routes that go around the dangerous areas found on them. */
async function gatherCandidates(from, to, mode, known, now) {
  const started = Date.now();
  const straight = haversineMeters(from.lat, from.lng, to.lat, to.lng);
  let calls = 1;
  const alternatives = straight <= ALTERNATIVES_MAX_METERS
    ? { alternative_routes: { target_count: 3, share_factor: 0.6, weight_factor: 1.8 } }
    : {};
  let candidates = await fetchRoutes(from, to, mode, alternatives);
  if (!candidates.length && alternatives.alternative_routes) {
    candidates = await fetchRoutes(from, to, mode);
    calls += 1;
  }
  if (!candidates.length) return [];
  await scoreRoutes(candidates, known, now);

  let avoided = 0;
  let redOnly = false;
  while (calls < MAX_PROVIDER_CALLS && straight <= AVOID_MAX_METERS && Date.now() - started < SEARCH_BUDGET_MS) {
    let cells = cellsToAvoid(known, from, to);
    if (redOnly) cells = cells.filter((c) => known.get(c).level === 'RED');
    if (!cells.length || cells.length === avoided) break;
    avoided = cells.length;
    calls += 1;
    const detour = (await fetchRoutes(from, to, mode, avoiding(cells))).slice(0, 1);
    if (!detour.length) {
      if (redOnly) break;
      redOnly = true; // no way around everything: at least try to avoid the red areas
      avoided = 0;
      continue;
    }
    candidates = candidates.concat(detour);
    await scoreRoutes(detour, known, now);
  }
  return candidates;
}

/** Railway and metro stations beside the routes, so the phone does not treat waiting for a train as a worry. */
async function stationsNear(paths) {
  const apiKey = process.env.GEOAPIFY_API_KEY;
  if (!apiKey) return [];
  const points = paths.flatMap((p) => samplePath(p, STATION_RADIUS_METERS));
  const lats = points.map((p) => p[0]);
  const lngs = points.map((p) => p[1]);
  try {
    const response = await axios.get('https://api.geoapify.com/v2/places', {
      params: {
        categories: 'public_transport.train,public_transport.subway',
        filter: `rect:${Math.min(...lngs) - 0.002},${Math.min(...lats) - 0.002},${Math.max(...lngs) + 0.002},${Math.max(...lats) + 0.002}`,
        limit: 100,
        apiKey,
      },
      timeout: 4000,
    });
    return (response.data?.features || [])
      .map((f) => [f.properties?.lat, f.properties?.lon])
      .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng) && points.some((p) => haversineMeters(lat, lng, p[0], p[1]) <= STATION_RADIUS_METERS));
  } catch (error) {
    logger.warn(`[places] station lookup failed: ${error.response ? `HTTP ${error.response.status}` : error.code || error.message}`);
    return [];
  }
}

const LABELS = ['fastest', 'balanced', 'safest'];

/** The chosen routes in the app's shape; the same road is listed once with several labels. */
function toOptions(chosen) {
  const options = [];
  for (const label of LABELS) {
    const pick = chosen[label];
    const existing = options.find((o) => o.pick === pick);
    if (existing) existing.labels.push(label);
    else options.push({ pick, labels: [label] });
  }
  const { fastest } = chosen;
  return options.map(({ pick, labels }) => ({
    key: labels[0],
    labels,
    path: safeRoute.toPath(pick.edges),
    distanceMeters: Math.round(pick.m.meters),
    durationSeconds: Math.round(pick.m.seconds),
    extraSeconds: Math.round(pick.m.seconds - fastest.m.seconds),
    lessRiskPercent: Math.max(0, Math.round((1 - pick.m.cost / fastest.m.cost) * 100) || 0),
    combined: pick.spliced,
    risk: {
      ...summariseRisk([...pick.m.cells.values()].map((level) => ({ level })), LEVEL_ORDER),
      meanScore: Math.round(pick.m.meanScore),
      truncated: false,
    },
  }));
}

/**
 * Fastest, balanced and safest routes. The first fields describe the fastest one, as before, for older app versions.
 * SAFE_ROUTES=false (or no routing provider) gives the single route of earlier versions.
 */
async function route(from, to, mode = 'foot') {
  if (process.env.SAFE_ROUTES === 'false') return simpleRoute(from, to, mode);

  const key = [mode, from.lat.toFixed(4), from.lng.toFixed(4), to.lat.toFixed(4), to.lng.toFixed(4)].join(',');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const known = new Map(); // cell -> {score, level}
  const candidates = await gatherCandidates(from, to, mode, known, new Date());
  const riskAt = (lat, lng) => {
    const cell = cellAt(lat, lng);
    return { cell, ...(known.get(cell) || { score: null, level: riskCfg.unknownLevel }) };
  };
  const chosen = candidates.length ? safeRoute.selectRoutes(candidates, riskAt, { splice: mode === 'foot' }) : null;
  if (!chosen) return simpleRoute(from, to, mode);

  // a joined path only uses pieces of scored candidates, so every hexagon on it already has a score
  const options = toOptions(chosen);
  const stations = await stationsNear(options.map((o) => o.path));
  const data = {
    source: 'openrouteservice',
    mode,
    path: options[0].path,
    distanceMeters: options[0].distanceMeters,
    durationSeconds: options[0].durationSeconds,
    risk: options[0].risk,
    options,
    candidatesCompared: candidates.length,
    stations,
  };
  if (cache.size > 200) cache.clear();
  cache.set(key, { at: Date.now(), data });
  return data;
}

module.exports = { search, route };
