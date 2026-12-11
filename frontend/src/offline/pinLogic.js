'use strict';

/**
 * Safety PIN and duress PIN (pure; hashing and storage are passed in or done by services/safetyPin.js).
 * With PINs set, "I'm safe" asks for one. The safety PIN means safe. The duress PIN looks exactly the same on
 * screen and silently sends an SOS.
 */
const validPin = (pin) => /^\d{4,8}$/.test(String(pin || ''));

/** @returns {string|null} why the two PINs cannot be used */
function pinProblem(safe, duress) {
  if (!validPin(safe) || !validPin(duress)) return 'Each PIN needs 4 to 8 digits.';
  if (safe === duress) return 'The two PINs must be different.';
  // one typed digit too few or too many must not turn one PIN into the other
  if (safe.startsWith(duress) || duress.startsWith(safe)) return 'One PIN must not be the start of the other.';
  return null;
}

async function makeRecord(safe, duress, salt, hash) {
  return { salt, safe: await hash(`${salt}:${safe}`), duress: await hash(`${salt}:${duress}`) };
}

/** @returns {Promise<'safe'|'duress'|null>} */
async function classifyPin(pin, record, hash) {
  if (!record || !validPin(pin)) return null;
  const h = await hash(`${record.salt}:${pin}`);
  if (h === record.safe) return 'safe';
  return h === record.duress ? 'duress' : null;
}

module.exports = { validPin, pinProblem, makeRecord, classifyPin };
