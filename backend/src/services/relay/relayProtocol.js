const crypto = require('crypto');

/**
 * Bluetooth relay protocol, server side. The Android side is
 * frontend/modules/safetours-relay/android/.../RelayCrypto.kt and RelayMessages.kt: change them together.
 *
 * Every signed part is a JSON STRING, and the signature covers exactly those bytes, so neither side has to
 * re-serialise anything. Signatures are ECDSA P-256 / SHA-256 in DER (Android's and Node's default).
 *
 *   credential  signed by the SERVER while the phone is online: who the user is, their own phone number (so the
 *               authority can call back), the authority number to text, the phone's public key, an expiry.
 *               Emergency contacts are never in it.
 *   alert       { body, sig, cred, credSig, hops, via }   body signed by the victim's phone
 *   receipt     { body, sig, cred?, credSig? }            "stored" is signed by the server; "sms" by the phone that
 *                                                          texted; "cancel" by the victim's phone
 */
const MAX_PART = 4000;

const sign = (privateKey, text) => crypto.sign('sha256', Buffer.from(text, 'utf8'), privateKey).toString('base64');

function verify(publicKey, text, signature) {
  try {
    return crypto.verify('sha256', Buffer.from(text, 'utf8'), publicKey, Buffer.from(String(signature), 'base64'));
  } catch (e) {
    return false;
  }
}

/** The phone's public key (base64 SPKI). Null unless it really is a P-256 key. */
function devicePublicKey(b64) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(String(b64), 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1' ? key : null;
  } catch (e) {
    return null;
  }
}

const parse = (text) => {
  if (typeof text !== 'string' || !text || text.length > MAX_PART) return null;
  try {
    const o = JSON.parse(text);
    return o && typeof o === 'object' ? o : null;
  } catch (e) {
    return null;
  }
};

/**
 * Checks "this was signed by a phone whose identity this server issued".
 * `at` is when the signed thing was made: a credential must have been valid THEN (a late delivery is still real).
 * @returns {{ok:true, body:Object, cred:Object}|{ok:false, reason:string}}
 */
function openSigned(message, serverPublicKey) {
  const { body, sig, cred, credSig } = message || {};
  const credential = parse(cred);
  const content = parse(body);
  if (!credential || !content) return { ok: false, reason: 'malformed' };
  if (!verify(serverPublicKey, cred, credSig)) return { ok: false, reason: 'unknown_identity' };
  const key = devicePublicKey(credential.key);
  if (!key || !verify(key, body, sig)) return { ok: false, reason: 'bad_signature' };
  if (!(Number(content.at) <= Number(credential.exp))) return { ok: false, reason: 'identity_expired' };
  return { ok: true, body: content, cred: credential };
}

const ID = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Is this alert body usable? Ages are checked against the server clock.
 * @returns {string|null} the problem, or null
 */
function alertProblem(body, { now, maxAgeMs, maxFutureMs }) {
  if (!ID.test(String(body.id || ''))) return 'bad_id';
  const at = Number(body.at);
  if (!Number.isFinite(at)) return 'bad_time';
  if (at - now > maxFutureMs) return 'from_the_future';
  if (now - at > maxAgeMs) return 'too_old';
  const hasLat = body.lat !== undefined && body.lat !== null;
  const hasLng = body.lng !== undefined && body.lng !== null;
  if (hasLat !== hasLng) return 'bad_location';
  if (hasLat && !(Math.abs(Number(body.lat)) <= 90 && Math.abs(Number(body.lng)) <= 180)) return 'bad_location';
  return null;
}

module.exports = { sign, verify, devicePublicKey, openSigned, alertProblem, parse, ID };
