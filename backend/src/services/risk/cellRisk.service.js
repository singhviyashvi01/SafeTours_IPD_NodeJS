const h3 = require('h3-js');
const GridCell = require('../../models/GridCell');
const cfg = require('../../config/risk.config');
const { evaluate } = require('./riskEngine');
const feedStatus = require('./feedStatus.service');
const scoreService = require('./scoreService');
const ApiError = require('../../utils/apiError');
const logger = require('../../utils/logger');

const H3_RESOLUTION = 9;
const MAX_CELLS_RETURNED = 3000; // response cap
const MAX_CELLS_SCANNED = 15000; // more than the whole grid, so a city-wide box is never silently cut
const LEVEL_ORDER = cfg.thresholds.map((t) => t.level); // GREEN..RED

const COMPONENT_KEYS = Object.keys(cfg.components);

function toCell(lat, lng) {
  const latitude = Number(lat);
  const longitude = Number(lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new ApiError(400, 'Latitude and longitude must be valid numbers.');
  }
  return h3.latLngToCell(latitude, longitude, H3_RESOLUTION);
}

/** Where a cell's crime score came from, for the app to show next to it. Null when the cell has no crime score. */
function crimeSourceOf(cell) {
  const crime = cell && cell.components && cell.components.crime;
  if (!crime || !Number.isFinite(crime.score) || !crime.meta) return null;
  const { source, localities, note } = crime.meta;
  return { source: source || null, localities: localities || [], note: note || null };
}

/** The headlines behind a cell's news score, for the app to show. Empty when no article names this cell. */
function newsItemsOf(cell) {
  const items = cell && cell.components && cell.components.news && cell.components.news.meta && cell.components.news.meta.items;
  if (!Array.isArray(items)) return [];
  return items.map(({ title, hazard, location, source, publishedAt }) => ({ title, hazard, location, source, publishedAt }));
}

/** Compact public view of an evaluation result (shared by every risk endpoint). */
function publicView(h3Index, cell, result) {
  const flat = {};
  const details = {};
  for (const k of Object.keys(result.breakdown)) {
    const b = result.breakdown[k];
    flat[k] = b.score;
    details[k] = {
      status: b.status,
      available: b.available,
      stale: b.stale,
      appliedWeight: b.appliedWeight,
      ageMinutes: b.ageMinutes,
      lowConfidence: b.lowConfidence,
      demo: b.demo,
      reports: b.reports,
      noReports: b.noReports,
    };
  }
  const [lat, lng] = cell && cell.center ? [cell.center.lat, cell.center.lng] : h3.cellToLatLng(h3Index);
  return {
    h3Index,
    cellId: cell ? cell._id : null,
    insideCoverage: Boolean(cell),
    center: { latitude: lat, longitude: lng },
    engine: result.engine,
    override: result.override || null,
    riskLevel: result.level,
    totalRiskScore: result.totalRisk,
    alertScore: result.alertScore ?? null,
    dataConfidence: result.dataConfidence,
    confidenceLabel: result.confidenceLabel,
    lowConfidence: result.lowConfidence,
    lowConfidenceReasons: result.lowConfidenceReasons,
    notes: result.notes,
    demo: result.demo,
    missing: result.missing,
    stale: result.stale,
    topFactor: result.topFactor,
    breakdown: flat,
    componentDetails: details,
    modifiers: result.modifiers,
    crimeSource: crimeSourceOf(cell),
    newsItems: result.newsItems || newsItemsOf(cell),
    computedAt: result.computedAt,
  };
}

async function loadFeeds() {
  try {
    return await feedStatus.getAll();
  } catch (e) {
    logger.error('[cellRisk] could not read feed status; treating all feeds as unknown', e);
    return {};
  }
}

const BACKUP_NOTE = 'Backup scoring: the score service is not reachable';

/**
 * How busy the places around a cell usually are right now, 0..1, from the hourly crowd model (stations,
 * markets, ...). Left out when that data is missing, demo, or old.
 */
function activityOf(cell, now) {
  const crowd = cell && cell.components && cell.components.crowd;
  if (!crowd || !Number.isFinite(crowd.score) || !crowd.updatedAt || (crowd.meta && crowd.meta.demo)) return undefined;
  const ageMinutes = (now.getTime() - new Date(crowd.updatedAt).getTime()) / 60000;
  return Math.abs(ageMinutes) <= cfg.components.crowd.ttlMinutes ? crowd.score / 100 : undefined;
}

/**
 * Results for many cells ({ h3Index, cell }): from the score service, and from the Node engine for every
 * cell the service did not score. `engine: 'node'` skips the service (admin debug).
 */
async function evaluateMany(items, { now, feeds, engine }) {
  const remote =
    engine === 'node'
      ? { results: new Map(), down: false }
      : await scoreService.scoreCells(
          items.map(({ h3Index, cell }) => {
            const [lat, lng] = cell && cell.center ? [cell.center.lat, cell.center.lng] : h3.cellToLatLng(h3Index);
            return { h3Index, lat, lng, activity: activityOf(cell, now || new Date()) };
          }),
          { now }
        );

  return items.map(({ h3Index, cell }) => {
    const scored = remote.results.get(h3Index);
    if (scored) return scored;
    const result = evaluate({ components: (cell && cell.components) || {}, feeds, now });
    result.engine = 'node';
    if (remote.down && !result.unknown) result.notes = [BACKUP_NOTE, ...result.notes];
    return result;
  });
}

/** Full evaluation of one cell (also used by the admin debug endpoint). */
async function evaluateCell(h3Index, { now = new Date(), engine } = {}) {
  const cell = await GridCell.findOne({ h3Index }).select('h3Index center components').lean();
  const feeds = await loadFeeds();
  const [result] = await evaluateMany([{ h3Index, cell }], { now, feeds, engine });
  return { cell, feeds, result };
}

async function getCellRisk(h3Index, opts) {
  const { cell, result } = await evaluateCell(h3Index, opts);
  return publicView(h3Index, cell, result);
}

/** Evaluates many cells with one grid query and one feed lookup. Cells outside the grid come back UNKNOWN. */
async function getCellsRisk(h3Indexes, { now = new Date() } = {}) {
  const docs = await GridCell.find({ h3Index: { $in: h3Indexes } }).select('h3Index center components').lean();
  const byIndex = new Map(docs.map((d) => [d.h3Index, d]));
  const feeds = await loadFeeds();
  const items = h3Indexes.map((h3Index) => ({ h3Index, cell: byIndex.get(h3Index) || null }));
  const results = await evaluateMany(items, { now, feeds });
  return items.map((item, i) => ({ ...item, result: results[i] }));
}

async function getRiskAt(lat, lng, opts) {
  return getCellRisk(toCell(lat, lng), opts);
}

/**
 * Cells inside a bounding box whose evaluated level is at least `minLevel`.
 * UNKNOWN cells are excluded unless includeUnknown is set (an area with no data is not drawn).
 * Result shape matches what the map component already renders (polygon + riskLevel).
 */
async function listCellsInBox({ minLat, maxLat, minLng, maxLng, minLevel = 'YELLOW', includeUnknown = false, limit = 1500, compact = false }) {
  const minRank = LEVEL_ORDER.indexOf(cfg.normalizeLevel(minLevel));
  if (minRank < 0) throw new ApiError(400, `minLevel must be one of ${LEVEL_ORDER.join(', ')}`);

  const cap = Math.min(Number(limit) || 1500, MAX_CELLS_RETURNED);
  const docs = await GridCell.find({
    'center.lat': { $gte: Number(minLat), $lte: Number(maxLat) },
    'center.lng': { $gte: Number(minLng), $lte: Number(maxLng) },
  })
    .select('h3Index center components')
    .limit(MAX_CELLS_SCANNED)
    .lean();

  const feeds = await loadFeeds();
  const now = new Date();
  const out = [];
  let unknownCount = 0;

  const results = await evaluateMany(
    docs.map((doc) => ({ h3Index: doc.h3Index, cell: doc })),
    { now, feeds }
  );

  for (const [i, doc] of docs.entries()) {
    const result = results[i];
    if (result.unknown) {
      unknownCount += 1;
      if (!includeUnknown) continue;
    } else if (LEVEL_ORDER.indexOf(result.level) < minRank) {
      continue;
    }
    if (compact) {
      // Lean row for on-device caching: no polygon (the phone derives it from the H3 index).
      // baseRisk lets the phone re-apply the time-of-day modifier itself while offline.
      const components = {};
      for (const k of Object.keys(result.breakdown)) components[k] = result.breakdown[k].score;
      out.push({
        h3Index: doc.h3Index,
        riskLevel: result.level,
        totalRiskScore: result.totalRisk,
        baseRisk: result.baseRisk,
        dataConfidence: result.dataConfidence,
        lowConfidence: result.lowConfidence,
        demo: result.demo,
        topFactor: result.topFactor,
        components,
        // community reports filed in this cell (the community score itself is components.community)
        communityReports: result.breakdown.community ? result.breakdown.community.reports : 0,
        reason: result.notes?.[0] || null, // shown in zone notifications
      });
      if (out.length >= cap) break;
      continue;
    }
    out.push({
      _id: doc.h3Index,
      h3Index: doc.h3Index,
      location: { type: 'Point', coordinates: [doc.center.lng, doc.center.lat] },
      polygon: h3.cellToBoundary(doc.h3Index), // [[lat, lng], ...]
      radius: 200,
      riskLevel: result.level,
      totalRiskScore: result.totalRisk,
      dataConfidence: result.dataConfidence,
      lowConfidence: result.lowConfidence,
      demo: result.demo,
      topFactor: result.topFactor,
    });
    if (out.length >= cap) break;
  }

  // Most dangerous first.
  out.sort((a, b) => (b.totalRiskScore ?? -1) - (a.totalRiskScore ?? -1));
  return { cells: out, scanned: docs.length, unknownCells: unknownCount, truncated: out.length >= cap || docs.length >= MAX_CELLS_SCANNED };
}

/**
 * Writes one component for many cells in a single bulkWrite.
 * scoresByH3: { [h3Index]: 0..100 }. Cells that do not exist in the grid are ignored.
 * meta may be an object (same for every cell) or a function h3Index -> object.
 * `now` is written as the component's updatedAt (producers may pass an older time to age the data).
 */
async function setComponentScores(key, scoresByH3, { meta, now = new Date() } = {}) {
  if (!COMPONENT_KEYS.includes(key)) throw new Error(`Unknown risk component "${key}"`);
  const entries = Object.entries(scoresByH3 || {});
  if (entries.length === 0) return { matched: 0, modified: 0 };

  const ops = entries.map(([h3Index, score]) => ({
    updateOne: {
      filter: { h3Index },
      update: {
        $set: {
          [`components.${key}.score`]: Math.max(0, Math.min(100, Number(score))),
          [`components.${key}.updatedAt`]: now,
          ...(meta ? { [`components.${key}.meta`]: typeof meta === 'function' ? meta(h3Index) : meta } : {}),
        },
      },
    },
  }));

  let matched = 0;
  let modified = 0;
  const CHUNK = 1000;
  for (let i = 0; i < ops.length; i += CHUNK) {
    const res = await GridCell.bulkWrite(ops.slice(i, i + CHUNK), { ordered: false });
    matched += res.matchedCount || 0;
    modified += res.modifiedCount || 0;
  }
  return { matched, modified };
}

/**
 * Sets a component to 0 on every cell that currently holds a positive score for it,
 * except the listed cells (used after writing the fresh scores of a feed run).
 */
async function clearComponent(key, { now = new Date(), except = [] } = {}) {
  const filter = { [`components.${key}.score`]: { $gt: 0 } };
  if (except.length > 0) filter.h3Index = { $nin: except };
  const res = await GridCell.updateMany(
    filter,
    { $set: { [`components.${key}.score`]: 0, [`components.${key}.updatedAt`]: now }, $unset: { [`components.${key}.meta`]: '' } }
  );
  return res.modifiedCount || 0;
}

module.exports = {
  H3_RESOLUTION,
  toCell,
  evaluateCell,
  getCellRisk,
  getCellsRisk,
  getRiskAt,
  listCellsInBox,
  setComponentScores,
  clearComponent,
  publicView,
};
