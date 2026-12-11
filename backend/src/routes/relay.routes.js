const express = require('express');
const rateLimit = require('express-rate-limit');
const { verifyJWT } = require('../middleware/authMiddleware');
const { userLimiter } = require('../middleware/rateLimiters');
const { createRelayService } = require('../services/relay/relayService');
const keys = require('../services/relay/relayKeys');
const mailer = require('../services/relay/relayMailer');
const User = require('../models/User');
const SOSHistory = require('../models/SOSHistory');
const EmergencyContact = require('../models/EmergencyContact');
const sosService = require('../services/sosService');
const asyncHandler = require('../utils/asyncHandler');
const ApiResponse = require('../utils/apiResponse');
const cfg = require('../config/relay.config');

const relay = createRelayService({ keys, User, SOSHistory, EmergencyContact, sosService, mailer });
const router = express.Router();

// A relay phone belongs to a stranger and is not signed in as the victim: uploads are proven by signatures.
const uploads = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: cfg.uploadsPer15Min,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many relay uploads, try again shortly.' },
});
const registrations = userLimiter({ windowMs: 60 * 60 * 1000, limit: cfg.registrationsPerHour, message: 'Too many relay registrations.' });

router.post('/register', verifyJWT, registrations, asyncHandler(async (req, res) => {
  const out = await relay.register(req.user._id, req.body.publicKey);
  res.status(200).json(new ApiResponse(200, out, 'Relay identity issued.'));
}));

router.post('/alerts', uploads, asyncHandler(async (req, res) => {
  const out = await relay.acceptAlert(req.body);
  res.status(200).json(new ApiResponse(200, out, 'Alert stored.'));
}));

router.post('/receipts', uploads, asyncHandler(async (req, res) => {
  const out = await relay.acceptReceipt(req.body);
  res.status(200).json(new ApiResponse(200, out, 'Receipt stored.'));
}));

module.exports = router;
