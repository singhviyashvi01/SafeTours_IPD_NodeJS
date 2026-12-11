'use strict';

/**
 * Journey progress that does not move when the user does not.
 *
 * A phone standing still keeps reporting positions tens of metres apart (more indoors). Reading each one as movement
 * shows progress that never happened. So the position used for progress (the anchor) is a small filter:
 *   - readings without a usable accuracy, older ones and impossible jumps are ignored;
 *   - a reading inside the noise of the anchor (95% gate for a 2-D position error) only refines it, weighted by
 *     inverse variance;
 *   - a reading outside it moves the anchor only when a second reading agrees. A single GPS jump never does.
 * Progress stays 0 until the anchor is clearly away from where the journey started.
 */
const CONFIG = {
  maxAccuracyMeters: 50, // same bar the server uses to trust a position
  minAccuracyMeters: 5,
  gateSigmas: 2.45, // sqrt of the 95% chi-square value with 2 degrees of freedom
  minMoveMeters: 30,
  maxSpeedMps: 70,
  startRadiusMeters: 50,
  startSigmaMeters: 15,
};

function metres(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLng = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}

const initialTrack = () => ({ anchor: null, pending: null });

function observe(track, fix, cfg = CONFIG) {
  if (!fix || !Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude)) return track;
  if (!Number.isFinite(fix.accuracy) || fix.accuracy > cfg.maxAccuracyMeters) return track;
  const variance = Math.max(fix.accuracy, cfg.minAccuracyMeters) ** 2;
  const next = { latitude: fix.latitude, longitude: fix.longitude, variance, ts: fix.timestamp };
  const { anchor, pending } = track;
  if (!anchor) return { anchor: next, pending: null };
  if (next.ts <= anchor.ts) return track;

  const moved = metres(anchor, next);
  if (moved / ((next.ts - anchor.ts) / 1000) > cfg.maxSpeedMps) return track;
  const gate = Math.max(cfg.minMoveMeters, cfg.gateSigmas * Math.sqrt(anchor.variance + variance));

  if (moved <= gate) {
    const gain = anchor.variance / (anchor.variance + variance);
    return {
      anchor: {
        latitude: anchor.latitude + gain * (next.latitude - anchor.latitude),
        longitude: anchor.longitude + gain * (next.longitude - anchor.longitude),
        variance: Math.max(cfg.minAccuracyMeters ** 2, (1 - gain) * anchor.variance),
        ts: next.ts,
      },
      pending: null,
    };
  }
  // outside the noise: believe it once a later reading is nearer to it than to the old position
  if (pending && next.ts > pending.ts && metres(pending, next) < moved) return { anchor: next, pending: null };
  return { anchor, pending: next };
}

/**
 * @param {number[]} start GeoJSON [lng, lat]
 * @param {number[]} end   GeoJSON [lng, lat]
 * @returns {{percent:number, left:number}|null} null without a trusted position
 */
function progressOf(track, start, end, cfg = CONFIG) {
  const { anchor } = track;
  if (!anchor || !Array.isArray(start) || !Array.isArray(end)) return null;
  const from = { latitude: Number(start[1]), longitude: Number(start[0]) };
  const to = { latitude: Number(end[1]), longitude: Number(end[0]) };
  const total = metres(from, to);
  if (!(total > 0)) return null;
  const startNoise = Math.max(cfg.startRadiusMeters, 2 * Math.sqrt(anchor.variance + cfg.startSigmaMeters ** 2));
  if (metres(from, anchor) <= startNoise) return { percent: 0, left: total };
  const left = metres(anchor, to);
  return { percent: Math.round(Math.min(1, Math.max(0, 1 - left / total)) * 100), left };
}

module.exports = { CONFIG, initialTrack, observe, progressOf, metres };
