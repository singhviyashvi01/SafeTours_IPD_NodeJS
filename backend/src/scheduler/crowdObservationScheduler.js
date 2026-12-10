const scoreService = require('../services/risk/scoreService');
const cfg = require('../config/scoreService.config');
const logger = require('../utils/logger');

/**
 * Every window, sends the score service the number of app users per cell, so it can learn what is
 * normal for each place and hour (score-service/crowd_model.py). Reads the database, writes nothing to it.
 */
function startCrowdObservationScheduler(intervalMs = cfg.crowdWindowMinutes * 60 * 1000) {
  if (!scoreService.enabled()) return null;
  logger.info(`[crowdObservationScheduler] Starting (every ${intervalMs / 1000}s)...`);
  scoreService.sendCrowdObservation();
  return setInterval(() => scoreService.sendCrowdObservation(), intervalMs);
}

module.exports = { startCrowdObservationScheduler };
