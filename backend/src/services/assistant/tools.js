const cfg = require('../../config/assistant.config');
const { region, inRegion } = require('../../config/region.config');
const { sanitizeUntrusted } = require('./sanitize');

/**
 * What the assistant can look up beyond the snapshot of the user's own position. Every tool only READS: none can send
 * an SOS, file a report or change anything. They use the same services as the app's screens.
 *
 * A tool never throws to the model: it answers { error } and the model has to say it could not find out.
 */
const PLACE_TYPES = ['hospital', 'police', 'pharmacy', 'fire_station'];
const MODES = { walk: 'foot', drive: 'car' };

const text = (value, max) => sanitizeUntrusted(value, max);
const placeParam = { type: 'STRING', description: 'A locality, station, landmark or address in Mumbai, as the user said it' };

const declarations = [
  {
    name: 'check_area',
    description: 'Risk rating of another place in Mumbai (not where the user is now).',
    parameters: { type: 'OBJECT', properties: { place: placeParam }, required: ['place'] },
  },
  {
    name: 'find_places',
    description: 'Nearest hospital, police station, pharmacy or fire station around another place in Mumbai. For the user\'s own position use TRUSTED_CONTEXT.nearby instead.',
    parameters: { type: 'OBJECT', properties: { place: placeParam, type: { type: 'STRING', enum: PLACE_TYPES } }, required: ['place', 'type'] },
  },
  {
    name: 'plan_route',
    description: 'Routes from the user\'s position to a destination, compared by time and by risk.',
    parameters: { type: 'OBJECT', properties: { destination: placeParam, mode: { type: 'STRING', enum: Object.keys(MODES) } }, required: ['destination'] },
  },
  {
    name: 'get_forecast',
    description: 'Weather forecast for the next 24 hours, in 3-hour steps. Use it for any question about later today, tonight or tomorrow morning.',
    parameters: { type: 'OBJECT', properties: { place: { ...placeParam, description: 'Omit for the user\'s own position' } } },
  },
];

const istTime = (date) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(date);

function defaultDeps() {
  const axios = require('axios');
  const places = require('../places/placesService');
  const cellRisk = require('../risk/cellRisk.service');
  const nearby = require('../nearby/nearbyService');
  return {
    search: places.search,
    route: places.route,
    risk: (lat, lng, now) => cellRisk.getRiskAt(lat, lng, { now }),
    nearby: (lat, lng, type) => nearby.getNearbyForContext(lat, lng, { radius: cfg.context.nearbyRadiusM, perType: 3, types: [type] }),
    forecast: async (lat, lon) => {
      if (!process.env.OPENWEATHER_API_KEY) throw new Error('weather key not configured');
      const response = await axios.get('https://api.openweathermap.org/data/2.5/forecast', {
        params: { lat, lon, units: 'metric', cnt: 8, appid: process.env.OPENWEATHER_API_KEY },
        timeout: cfg.tools.timeoutMs,
      });
      return response.data?.list || [];
    },
  };
}

// Words that say little about WHICH place is meant.
const FILLER = new Set([region.name.toLowerCase(), 'india', 'maharashtra', 'the', 'of', 'in', 'at', 'near', 'to']);
const GENERIC = new Set(['east', 'west', 'north', 'south', 'station', 'railway', 'metro', 'road', 'area', 'beach', 'market', 'nagar']);
const words = (s) => String(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The search hit that is really the place asked for. A search service answers something even when it does not know
 * the place (the city itself, for one), and rating that would call an unrelated spot by the user's name for it. So a
 * hit must contain every telling word of the query; among those, the one matching most words, name first, wins.
 */
function bestMatch(query, results) {
  const wanted = words(query).filter((w) => !FILLER.has(w));
  const telling = wanted.filter((w) => !GENERIC.has(w));
  const must = telling.length ? telling : wanted;
  if (!must.length) return null;
  let best = null;
  for (const r of results) {
    if (!inRegion(r.latitude, r.longitude)) continue;
    const name = new Set(words(r.name));
    const all = new Set([...name, ...words(r.address)]);
    if (!must.every((w) => all.has(w))) continue;
    const score = wanted.reduce((sum, w) => sum + (name.has(w) ? 2 : all.has(w) ? 1 : 0), 0);
    if (!best || score > best.score) best = { r, score };
  }
  return best?.r || null;
}

async function locate(name, position, deps) {
  const query = String(name || '').trim().slice(0, 120);
  if (!query) throw new Error('no place was given');
  const near = position ? { lat: position.latitude, lng: position.longitude } : {};
  let hit = bestMatch(query, await deps.search(query, near));
  if (!hit && !query.toLowerCase().includes(region.name.toLowerCase())) hit = bestMatch(query, await deps.search(`${query}, ${region.name}`, near));
  if (!hit) throw new Error(`"${text(query, 60)}" was not found in ${region.name}, the only area covered`);
  return { lat: hit.latitude, lng: hit.longitude, matched: text(hit.address || hit.name, 100) };
}

const handlers = {
  async check_area({ place }, { position, now }, deps) {
    const at = await locate(place, position, deps);
    const r = await deps.risk(at.lat, at.lng, now);
    return {
      matchedPlace: at.matched,
      level: r.riskLevel,
      score: r.totalRiskScore,
      topFactor: r.topFactor,
      factorScores: r.breakdown || {},
      dataConfidence: r.confidenceLabel,
      sampleData: Boolean(r.demo),
      outdated: r.stale || [],
      noDataFor: r.missing || [],
      note: 'The rating is for the roughly 300 m around the matched point, not the whole locality.',
    };
  },

  async find_places({ place, type }, { position }, deps) {
    if (!PLACE_TYPES.includes(type)) throw new Error('unknown place type');
    const at = await locate(place, position, deps);
    const n = await deps.nearby(at.lat, at.lng, type);
    if (n.status === 'unavailable') throw new Error('place data is unavailable right now');
    return {
      matchedPlace: at.matched,
      places: (n.nearest?.[type] || []).map((p) => ({ name: p.name ? text(p.name, 60) : null, distanceMeters: p.distance, phone: p.phone ? text(p.phone, 20) : null })),
    };
  },

  async plan_route({ destination, mode = 'walk' }, { position }, deps) {
    if (!position) throw new Error("the user's location is not available");
    const at = await locate(destination, position, deps);
    const r = await deps.route({ lat: position.latitude, lng: position.longitude }, { lat: at.lat, lng: at.lng }, MODES[mode] || 'foot');
    const options = r.options?.length ? r.options : [{ labels: ['route'], ...r }];
    return {
      matchedPlace: at.matched,
      mode: mode === 'drive' ? 'drive' : 'walk',
      straightLineOnly: r.source === 'straight-line',
      routes: options.map((o) => ({
        labels: o.labels,
        km: Math.round(o.distanceMeters / 100) / 10,
        minutes: o.durationSeconds ? Math.round(o.durationSeconds / 60) : null,
        highestRiskLevel: o.risk?.worstLevel ?? null,
        averageRiskScore: o.risk?.meanScore ?? null,
        lessRiskThanFastestPercent: o.lessRiskPercent ?? null,
      })),
      howToStart: 'The user can start a monitored journey from the Journey button; you cannot start it.',
    };
  },

  async get_forecast({ place }, { position }, deps) {
    const at = place ? await locate(place, position, deps) : position && { lat: position.latitude, lng: position.longitude, matched: 'the current position' };
    if (!at) throw new Error("the user's location is not available");
    const list = await deps.forecast(at.lat, at.lng);
    if (!list.length) throw new Error('no forecast available');
    return {
      matchedPlace: at.matched,
      steps: list.map((s) => ({
        timeIST: istTime(new Date(s.dt * 1000)),
        temperatureC: Math.round(s.main?.temp),
        sky: text(s.weather?.[0]?.description, 40),
        chanceOfRainPercent: Math.round((s.pop || 0) * 100),
        rainMmIn3h: s.rain?.['3h'] ?? 0,
      })),
    };
  },
};

/**
 * @param {string} name
 * @param {Object} args from the model: treated as untrusted
 * @param {{position:{latitude:number, longitude:number}|null, now:Date}} context
 */
async function runTool(name, args, context, deps = defaultDeps()) {
  let timer;
  try {
    if (!Object.hasOwn(handlers, name)) return { error: 'unknown tool' };
    return await Promise.race([
      handlers[name](args || {}, context, deps),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the lookup took too long')), cfg.tools.timeoutMs); }),
    ]);
  } catch (error) {
    // only messages written above reach the model; anything else (an HTTP client's, say) could carry a key or a URL
    return { error: error.response || error.code ? 'the service is unavailable right now' : String(error.message).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { declarations, runTool, defaultDeps };
