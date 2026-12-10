/**
 * scoreService.config.js: how the backend talks to the Python score service (../score-service).
 *
 * The service is the risk calculator. The Node engine (services/risk/riskEngine.js) scores a cell only
 * when the service is off, unreachable, slow, or has no data for that cell.
 * Set SCORE_SERVICE_URL=off to use the Node engine alone.
 */
const num = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
};

module.exports = {
  url: (process.env.SCORE_SERVICE_URL || 'http://127.0.0.1:8000').replace(/\/+$/, ''),
  apiKey: process.env.SAFETOURS_API_KEY || '', // same value as in score-service/.env

  timeoutMs: num('SCORE_SERVICE_TIMEOUT_MS', 6000),
  retryAfterMs: 30 * 1000, // after a failed call, use the Node engine this long before trying again
  batchSize: 3000, // the service's limit per call

  resultTtlMs: 60 * 1000, // a cell's score is reused this long
  snapshotTtlMs: 30 * 1000, // community reports and user positions are re-read this often
  replayAfterMs: 10 * 60 * 1000, // a score for a time further from now than this is computed for that time

  // A report counts as verified once this many OTHER users confirmed it, and more confirmed than flagged it false.
  verifiedMinConfirmations: 1,
  maxReportsPerCell: 50,

  // Crowd: app users seen in a cell within this window. With fewer active users in total than the minimum,
  // "nobody here" says nothing about the street, so no count is sent and the crowd factor is "unavailable".
  crowdWindowMinutes: 15,
  crowdMinActiveUsers: num('CROWD_MIN_ACTIVE_USERS', 20),
};
