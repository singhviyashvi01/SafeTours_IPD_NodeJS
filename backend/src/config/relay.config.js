const hours = 3600000;

/**
 * Bluetooth relay (Phase 8).
 *
 * RELAY_AUTHORITY_NUMBER is the number a relay phone texts. Empty by default: nothing is texted until you set it.
 * While testing it MUST be a team member's phone. Short emergency numbers (112, 100, ...) are refused unless
 * RELAY_ALLOW_EMERGENCY_NUMBER=true, so a test can never reach a real control room by accident.
 */
function authorityNumber(env = process.env) {
  const typed = String(env.RELAY_AUTHORITY_NUMBER || '').replace(/[^\d+]/g, '');
  if (!typed) return '';
  const short = typed.replace(/\D/g, '').length < 8;
  if (short && String(env.RELAY_ALLOW_EMERGENCY_NUMBER).toLowerCase() !== 'true') return '';
  return typed;
}

module.exports = {
  authorityNumber,
  credentialDays: 30,
  maxAlertAgeMs: 24 * hours, // an alert carried for longer than this is dropped
  maxFutureMs: 10 * 60 * 1000, // phone clocks are not exact
  uploadsPer15Min: 120, // per IP: several phones behind one network can upload the same alert
  registrationsPerHour: 30, // per user
};
