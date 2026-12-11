const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const logger = require('../../utils/logger');

/**
 * The server's signing key. RELAY_SIGNING_KEY (PEM, "\n" allowed) wins; otherwise a key is made once and kept in
 * backend/relay-key.pem (git-ignored by *.pem). Losing it only means phones must come online once to get a new
 * identity, but a host with a temporary disk should set RELAY_SIGNING_KEY.
 */
const FILE = path.join(__dirname, '../../../relay-key.pem');
let cached = null;

function load() {
  if (cached) return cached;
  let pem = (process.env.RELAY_SIGNING_KEY || '').replace(/\\n/g, '\n').trim();
  if (!pem) {
    try {
      pem = fs.readFileSync(FILE, 'utf8');
    } catch (e) {
      pem = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
      try {
        fs.writeFileSync(FILE, pem, { mode: 0o600 });
        logger.info(`[relay] a new signing key was created: ${FILE}`);
      } catch (w) {
        logger.warn('[relay] could not save the signing key; phones will need a new identity after a restart');
      }
    }
  }
  const privateKey = crypto.createPrivateKey(pem);
  const publicKey = crypto.createPublicKey(privateKey);
  cached = { privateKey, publicKey, publicKeyB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
  return cached;
}

module.exports = { load };
