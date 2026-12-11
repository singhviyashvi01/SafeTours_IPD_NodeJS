const crypto = require('crypto');
const protocol = require('./relayProtocol');
const cfg = require('../../config/relay.config');
const ApiError = require('../../utils/apiError');
const logger = require('../../utils/logger');

const DAY = 86400000;
const REASON = { manual: 'Manual SOS', no_response: 'No answer to a safety check', duress: 'Duress code entered' };

/**
 * Server side of the Bluetooth relay. Dependencies are passed in so tests never touch the database.
 *
 * An uploaded alert goes through the SAME path as an ordinary SOS (sosService.createManual) with the alert id as
 * the idempotency key, which is also the key of the victim's own queued SOS: whichever arrives first creates the
 * record, every other copy returns it.
 */
function createRelayService({ keys, User, SOSHistory, EmergencyContact, sosService, mailer, now = () => Date.now() }) {
  /** Identity for one phone. Called while online. */
  async function register(userId, publicKey) {
    if (!protocol.devicePublicKey(publicKey)) throw new ApiError(400, 'publicKey must be a P-256 public key (base64 SPKI).');
    const user = await User.findById(userId).select('name username phone').lean();
    if (!user) throw new ApiError(404, 'User not found.');
    const { privateKey, publicKeyB64 } = keys.load();
    const authority = cfg.authorityNumber();
    const exp = now() + cfg.credentialDays * DAY;
    const cred = JSON.stringify({ v: 1, uid: String(userId), name: String(user.name || user.username || 'SafeTours user').slice(0, 40), phone: String(user.phone || '').slice(0, 20), key: publicKey, auth: authority, exp });
    return { cred, credSig: protocol.sign(privateKey, cred), serverKey: publicKeyB64, expiresAt: exp, authorityNumber: authority };
  }

  const open = (message) => {
    const out = protocol.openSigned(message, keys.load().publicKey);
    if (!out.ok) throw new ApiError(400, `Rejected: ${out.reason}`);
    return out;
  };

  /** A receipt the victim's phone can check: only this server can have made it. */
  function storedReceipt(id, at) {
    const body = JSON.stringify({ id, type: 'stored', at });
    return { body, sig: protocol.sign(keys.load().privateKey, body) };
  }

  async function emailContacts(record, cred, body) {
    if (!mailer || !mailer.configured()) return { configured: false, sent: 0 };
    const contacts = await EmergencyContact.find({ user: record.user }).lean();
    const to = contacts.map((c) => c.email).filter(Boolean);
    let sent = 0;
    for (const address of to) {
      try {
        await mailer.send(address, { name: cred.name, phone: cred.phone, body });
        sent += 1;
      } catch (e) {
        logger.warn(`[relay] email to a contact failed: ${e.message}`);
      }
    }
    return { configured: true, sent, withEmail: to.length };
  }

  /**
   * An alert uploaded by a relay phone (no login: the signatures are the proof).
   * @returns {{duplicate:boolean, receipt:{body:string,sig:string}}}
   */
  async function acceptAlert(message) {
    const { body, cred } = open(message);
    const problem = protocol.alertProblem(body, { now: now(), maxAgeMs: cfg.maxAlertAgeMs, maxFutureMs: cfg.maxFutureMs });
    if (problem) throw new ApiError(400, `Rejected: ${problem}`);

    const hasFix = body.lat !== undefined && body.lat !== null;
    const trigger = body.kind === 'no_response' ? 'NO_RESPONSE' : body.kind === 'duress' ? 'DURESS' : undefined;
    const out = await sosService.createManual(cred.uid, {
      location: hasFix ? { latitude: body.lat, longitude: body.lng, accuracy: body.acc, timestamp: body.fix || body.at } : undefined,
      reason: [REASON[body.kind] || REASON.manual, 'relayed by Bluetooth', String(body.note || '').slice(0, 80)].filter(Boolean).join(' - '),
      idempotencyKey: body.id,
      clientCreatedAt: new Date(body.at).toISOString(),
      trigger,
      silent: trigger === 'DURESS',
      allowNoContacts: true,
      allowNoLocation: true,
    });

    const record = out.record;
    const hops = Math.min(Math.max(Number(message.hops) || 0, 0), 20);
    // Kept for reference: that this SOS also travelled by Bluetooth, and over how many phones.
    await SOSHistory.updateOne(
      { _id: record._id },
      { $set: { 'metadata.relay.alertId': body.id, 'metadata.relay.receivedAt': new Date(now()), 'metadata.relay.hops': hops }, $inc: { 'metadata.relay.uploads': 1 } }
    );
    // Contacts are emailed once, by whichever upload created the record.
    if (!out.duplicate && record.status === 'active') {
      emailContacts(record, cred, body)
        .then((email) => SOSHistory.updateOne({ _id: record._id }, { $set: { 'metadata.relay.email': email } }))
        .catch((e) => logger.warn(`[relay] contact email step failed: ${e.message}`));
    }
    return { duplicate: Boolean(out.duplicate), receipt: storedReceipt(body.id, now()) };
  }

  /** Receipts relay phones bring back: "an authority was texted" and "the user cancelled". */
  async function acceptReceipt(message) {
    const { body, cred } = open(message);
    if (!protocol.ID.test(String(body.id || ''))) throw new ApiError(400, 'Rejected: bad_id');

    if (body.type === 'sms') {
      await SOSHistory.updateOne(
        { idempotencyKey: body.id },
        { $set: { 'metadata.relay.authoritySms': { at: new Date(Number(body.at)), hops: Number(body.hops) || 0 } } }
      );
      return { recorded: true };
    }

    if (body.type === 'cancel') {
      // Only the person who raised the alert can cancel it: the record is looked up under THEIR id.
      const record = await SOSHistory.findOne({ user: cred.uid, idempotencyKey: body.id });
      if (record) await sosService.cancel(cred.uid, record._id, { reason: 'Cancelled by user (relayed by Bluetooth)' });
      else {
        // The cancel overtook the alert: remember it, so a later copy of the alert alerts nobody.
        try {
          await SOSHistory.create({ user: cred.uid, idempotencyKey: body.id, type: 'manual', status: 'cancelled', cancelledAt: new Date(now()), cancelledBy: 'user', cancelReason: 'Cancelled before it arrived', triggeredAt: new Date(Number(body.at)) });
        } catch (e) {
          if (e.code !== 11000) throw e;
        }
      }
      return { recorded: true };
    }
    throw new ApiError(400, 'Rejected: unknown receipt');
  }

  return { register, acceptAlert, acceptReceipt, newId: () => crypto.randomUUID() };
}

module.exports = { createRelayService };
