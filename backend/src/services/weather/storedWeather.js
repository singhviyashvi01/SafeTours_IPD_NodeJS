const wcfg = require('../../config/weather.config');
const feedStatus = require('../risk/feedStatus.service');
const { haversineMeters } = require('../../config/region.config');

/**
 * The reading of the last successful refresh at the sample point nearest to (lat, lon), marked stale. Survives a
 * restart, unlike the in-memory cache. Null when it is too old, too far or there is none: nothing is made up.
 */
function pickStored(feed, lat, lon, now = Date.now()) {
  const at = feed?.updatedAt ? new Date(feed.updatedAt).getTime() : NaN;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(now - at <= wcfg.cache.maxStaleMs)) return null;
  let best = null;
  for (const o of feed.stats?.observations || []) {
    const point = wcfg.samplePoints.find((p) => p.name === o.name);
    if (!point || !o.ok || !Number.isFinite(o.temperatureC)) continue;
    const distance = haversineMeters(lat, lon, point.lat, point.lng);
    if (distance <= wcfg.interpolation.maxDistanceMeters && (!best || distance < best.distance)) best = { o, distance };
  }
  if (!best) return null;
  return {
    temperature: best.o.temperatureC,
    weatherDescription: best.o.condition,
    rainMmPerHour: best.o.rainMmPerHour,
    visibility: best.o.visibilityM,
    sample: best.o.name,
    stale: true,
    cachedAt: new Date(at).toISOString(),
  };
}

const lastStoredWeather = async (lat, lon) => pickStored((await feedStatus.getAll()).weather, lat, lon);

module.exports = { lastStoredWeather, pickStored };
