/**
 * Client of the Python score service.
 *
 * Sends each cell's location, community reports, crowd count and usual busyness to POST /score/batch and turns the answer
 * into the same result shape riskEngine.evaluate() produces, so every caller works with either engine.
 * It never throws: a cell it cannot score is simply absent from the answer.
 */
const axios = require('axios');
const h3 = require('h3-js');
const defaultCfg = require('../../config/scoreService.config');
const riskCfg = require('../../config/risk.config');
const communityCfg = require('../../config/communityConfig');
const logger = require('../../utils/logger');

// factor names of the service -> names used by the backend and the app
const KEYS = { crime: 'crime', weather: 'weather', crowd: 'crowd', community_reports: 'community', news: 'news', infra: 'infra', time: 'time' };
const LABELS = { crime: 'Crime', weather: 'Weather', crowd: 'Crowd', community: 'Community', news: 'News', infra: 'Police and hospitals', time: 'Time' };
const NEWS_NEARBY_METERS = 1500;
const MAX_NEWS_ITEMS = 3;

/** 1..5 severity from the category's points (5..50). */
const severityOf = (incidentType) => {
  const category = communityCfg.incidentCategories[incidentType] || communityCfg.incidentCategories.Other;
  return Math.min(5, Math.max(1, Math.round(category.severity / 10)));
};

/** Cell index -> the active incidents filed in it. */
function groupByCell(incidents) {
  const out = new Map();
  for (const inc of incidents) {
    if (!out.has(inc.h3CellId)) out.set(inc.h3CellId, []);
    out.get(inc.h3CellId).push(inc);
  }
  return out;
}

/**
 * The reports the service gets for one cell.
 * A repeat report by another user is stored as a confirmation of the first one, so a verified incident is
 * sent once per independent witness. Incidents in nearby cells count only when widely enough confirmed,
 * with the same distance factors the Node community score uses.
 */
function reportsFor(h3Index, byCell, cfg = defaultCfg) {
  const out = [];
  let own = 0;
  const rings = [{ ring: 0, factor: 1 }, ...communityCfg.scoring.neighbours.rings];
  if (byCell.size === 0) return { reports: out, own };

  const distances = h3.gridDiskDistances(h3Index, Math.max(...rings.map((r) => r.ring)));
  for (const { ring, factor } of rings) {
    for (const cell of distances[ring] || []) {
      for (const inc of byCell.get(cell) || []) {
        if (ring === 0) own += 1;
        const confirmed = inc.confirmationCount || 0;
        const flagged = inc.falseReportCount || 0;
        if (ring > 0 && confirmed < communityCfg.scoring.neighbours.minConfirmations) continue;
        const severity = Math.round(severityOf(inc.incidentType) * factor);
        if (severity < 1) continue;
        const verified = confirmed >= cfg.verifiedMinConfirmations && confirmed > flagged;
        const witnesses = verified ? 1 + confirmed - flagged : 1;
        for (let i = 0; i < witnesses && out.length < cfg.maxReportsPerCell; i += 1) {
          out.push({
            severity,
            timestamp: new Date(inc.createdAt).toISOString(),
            verified,
            id: inc._id ? String(inc._id) : undefined,
            category: inc.incidentType,
            ring, // the service lets report text raise a severity only in the report's own cell
            text: inc.description ? String(inc.description).slice(0, 1000) : undefined,
          });
        }
      }
    }
  }
  return { reports: out, own };
}

const metres = (lat1, lng1, lat2, lng2) => h3.greatCircleDistance([lat1, lng1], [lat2, lng2], h3.UNITS.m);

/** Headlines to show for a cell: those naming a place close to it first. */
function newsItemsFor(lat, lng, events) {
  const near = (e) => (e.places || []).some((p) => metres(lat, lng, p.lat, p.lng) <= NEWS_NEARBY_METERS);
  return [...(events || [])]
    .sort((a, b) => Number(near(b)) - Number(near(a)))
    .slice(0, MAX_NEWS_ITEMS)
    .map((e) => ({
      title: e.title,
      hazard: e.keyword,
      location: e.places && e.places[0] ? e.places[0].name : null,
      source: e.source,
      publishedAt: e.published,
    }));
}

/** App users per cell from their latest positions. */
function countByCell(positions) {
  const counts = new Map();
  for (const [lng, lat] of positions) {
    const cell = h3.latLngToCell(lat, lng, 9);
    counts.set(cell, (counts.get(cell) || 0) + 1);
  }
  return counts;
}

/** One answer of the service in the shape of riskEngine.evaluate(). */
function toResult(answer, { ownReports = 0, now = new Date(), newsItems = [] } = {}) {
  const missing = answer.unavailable.map((k) => KEYS[k]);
  const stale = answer.stale.map((k) => KEYS[k]);

  const breakdown = {};
  for (const [theirs, key] of Object.entries(KEYS)) {
    const score = answer.breakdown[theirs] ?? null;
    breakdown[key] = {
      label: LABELS[key],
      score,
      status: score === null ? 'missing' : stale.includes(key) ? 'stale' : 'fresh',
      available: score !== null,
      stale: stale.includes(key),
      appliedWeight: null,
      ageMinutes: null,
      lowConfidence: false,
      demo: false,
      reports: key === 'community' ? ownReports : 0,
      noReports: key === 'community' && ownReports === 0 && score === 0,
    };
  }

  const dataConfidence = answer.confidence;
  const confidenceLabel =
    dataConfidence >= riskCfg.confidence.high ? 'HIGH' : dataConfidence >= riskCfg.confidence.medium ? 'MEDIUM' : 'LOW';

  const notes = [];
  if (answer.override) notes.push(answer.override);
  // the service names the event or combination that raised the score
  else if (answer.highlights?.length) notes.push(...answer.highlights.slice(0, 2));
  else if (breakdown.news.score > 0 && answer.reasons[0]) notes.push(answer.reasons[0]);
  if (ownReports > 0 && breakdown.community.score === 0) {
    notes.push('Reports here do not count until another user confirms them');
  }

  return {
    engine: 'score-service',
    totalRisk: answer.score,
    alertScore: answer.alert_score ?? null, // a little higher than the score when data is thin
    level: answer.zone,
    override: answer.override || null,
    notes,
    baseRisk: null, // the service already includes the time of day, so the phone must not apply it again
    dataConfidence,
    confidenceLabel,
    lowConfidence: confidenceLabel === 'LOW' || missing.includes('crime'),
    lowConfidenceReasons: missing.map((k) => `${k} data unavailable`),
    demo: false,
    unknown: false,
    missing,
    stale,
    topFactor: answer.top_factor ? KEYS[answer.top_factor] : null,
    breakdown,
    modifiers: null,
    newsItems: breakdown.news.score > 0 || answer.override ? newsItems : [],
    computedAt: now.toISOString(),
  };
}

// ── database reads ──────────────────────────────────────────────────────────

async function loadIncidents(now) {
  const Incident = require('../../models/Incident');
  return Incident.find({ status: 'ACTIVE', expiresAt: { $gt: now } })
    .select('incidentType description h3CellId createdAt confirmationCount falseReportCount')
    .lean();
}

/** The latest position of every user seen in the window: [[lng, lat], ...]. */
async function loadActivePositions(since) {
  const Location = require('../../models/Location');
  const rows = await Location.aggregate([
    { $match: { timestamp: { $gte: since } } },
    { $sort: { timestamp: -1 } },
    { $group: { _id: '$userId', position: { $first: '$location.coordinates' } } },
  ]);
  return rows.map((r) => r.position);
}

function createScoreService({
  cfg = defaultCfg,
  http = axios,
  clock = Date.now,
  incidents = loadIncidents,
  positions = loadActivePositions,
} = {}) {
  const results = new Map(); // h3Index -> { result, at }
  let snapshot = null;
  let downUntil = 0;
  let wasUp = null;

  const enabled = () => Boolean(cfg.apiKey) && cfg.url !== 'off';

  async function readSnapshot() {
    if (snapshot && clock() - snapshot.at < cfg.snapshotTtlMs) return snapshot;
    const now = new Date(clock());
    const [active, seen] = await Promise.all([
      incidents(now),
      positions(new Date(clock() - cfg.crowdWindowMinutes * 60000)),
    ]);
    const crowd = seen.length >= cfg.crowdMinActiveUsers ? countByCell(seen) : null;
    snapshot = { at: clock(), byCell: groupByCell(active), crowd };
    return snapshot;
  }

  function report(up, detail) {
    if (up === wasUp) return;
    wasUp = up;
    if (up) logger.info(`[scoreService] connected to ${cfg.url}: risk comes from the score service.`);
    else logger.warn(`[scoreService] unavailable (${detail}): using the Node risk engine.`);
  }

  async function ask(batch, data, now, replay) {
    const requested = batch.map(({ h3Index, lat, lng, activity }) => {
      const { reports, own } = reportsFor(h3Index, data.byCell, cfg);
      const body = {
        id: h3Index,
        lat,
        lng,
        community_reports: reports,
        ...(data.crowd ? { crowd_count: data.crowd.get(h3Index) || 0 } : {}),
        ...(Number.isFinite(activity) ? { activity } : {}),
      };
      return { own, body };
    });
    const response = await http.post(
      `${cfg.url}/score/batch`,
      { cells: requested.map((r) => r.body), ...(replay ? { at: now.toISOString() } : {}) },
      { headers: { 'X-API-Key': cfg.apiKey }, timeout: cfg.timeoutMs, maxBodyLength: Infinity, maxContentLength: Infinity }
    );
    const { results: answers, news_events: events } = response.data;
    const ownById = new Map(requested.map((r) => [r.body.id, r]));
    return answers
      .filter((a) => a.zone !== riskCfg.UNKNOWN) // no data there: the Node engine may know more
      .map((a) => {
        const { own, body } = ownById.get(a.id);
        return [a.id, toResult(a, { ownReports: own, now, newsItems: newsItemsFor(body.lat, body.lng, events) })];
      });
  }

  /**
   * @param {Array<{h3Index:string, lat:number, lng:number, activity?:number}>} cells
   * @returns {Promise<{results: Map<string, Object>, down: boolean}>} down = enabled but not answering
   */
  async function scoreCells(cells, { now = new Date() } = {}) {
    const out = new Map();
    if (!enabled() || cells.length === 0) return { results: out, down: false };

    const replay = Math.abs(clock() - now.getTime()) > cfg.replayAfterMs;
    const wanted = [];
    for (const cell of cells) {
      const hit = replay ? null : results.get(cell.h3Index);
      if (hit && clock() - hit.at < cfg.resultTtlMs) out.set(cell.h3Index, hit.result);
      else wanted.push(cell);
    }
    if (wanted.length === 0) return { results: out, down: false };
    if (clock() < downUntil) return { results: out, down: true };

    try {
      const data = await readSnapshot();
      for (let i = 0; i < wanted.length; i += cfg.batchSize) {
        for (const [h3Index, result] of await ask(wanted.slice(i, i + cfg.batchSize), data, now, replay)) {
          out.set(h3Index, result);
          if (!replay) results.set(h3Index, { result, at: clock() });
        }
      }
      report(true);
      return { results: out, down: false };
    } catch (error) {
      downUntil = clock() + cfg.retryAfterMs;
      // never log the request: its headers carry the API key
      report(false, error.response ? `HTTP ${error.response.status}` : error.code || error.message);
      return { results: out, down: true };
    }
  }

  /**
   * Tells the service how many users are where right now, for its crowd history. Only counts, no user
   * IDs. Never throws. @returns {Promise<boolean>} whether the service stored it
   */
  async function sendCrowdObservation() {
    if (!enabled() || clock() < downUntil) return false;
    try {
      const seen = await positions(new Date(clock() - cfg.crowdWindowMinutes * 60000));
      await http.post(
        `${cfg.url}/crowd/observations`,
        { at: new Date(clock()).toISOString(), total: seen.length, counts: Object.fromEntries(countByCell(seen)) },
        { headers: { 'X-API-Key': cfg.apiKey }, timeout: cfg.timeoutMs }
      );
      return true;
    } catch (error) {
      logger.warn(`[scoreService] crowd observation not stored: ${error.response ? `HTTP ${error.response.status}` : error.code || error.message}`);
      return false;
    }
  }

  /** Call when community reports change, so the next request re-scores. */
  function clearCache() {
    results.clear();
    snapshot = null;
  }

  return { enabled, scoreCells, sendCrowdObservation, clearCache };
}

module.exports = { ...createScoreService(), createScoreService, reportsFor, toResult, newsItemsFor, groupByCell, severityOf };
