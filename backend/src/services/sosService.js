const SOSHistory = require('../models/SOSHistory');
const Location = require('../models/Location');
const Journey = require('../models/Journey');
const EmergencyContact = require('../models/EmergencyContact');
const UserGeofenceState = require('../models/UserGeofenceState');
const notificationService = require('./notificationService');
const smsService = require('./smsService');
const cfg = require('../config/geofence.config');
const { confirmDeadline, secondsLeft } = require('./sos/sosPolicy');
const { decideLateness, splitBySmsReport, formatIst, formatLateBy } = require('./sos/sosLate');
const ApiError = require('../utils/apiError');
const logger = require('../utils/logger');

/**
 * SOS service.
 *
 * Flow
 *  - Manual SOS (POST /api/sos): active immediately, contacts notified.
 *  - Safety checks (geofence ENTER, Shadow Mode ETA passed): created as pending_confirmation with a
 *    persisted deadline (confirmBy). The user can cancel ("I'm safe") or confirm ("Send SOS now").
 *    With no answer, processDue() (run by scheduler/safetyScheduler.js every few seconds) escalates it.
 *    The deadline lives in MongoDB, so it survives a server restart: there are no in-memory timers.
 *  - One pending-or-active record per user. Idempotency keys make retried requests return the
 *    original record instead of creating another.
 *
 *  - The phone's own ladder sends POST /api/sos with trigger NO_RESPONSE or DURESS. A DURESS record is `silent`:
 *    the user gets no notification and does not see it while it is active, so someone watching the screen cannot
 *    tell. A later ordinary SOS is not blocked by it.
 *
 * Contacts are phone numbers, not app users: they are reached by SMS only (Twilio if configured, else
 * the server only logs and the app opens the on-device composer when it is open).
 */

const OPEN = ['pending_confirmation', 'active'];
const isDuplicateKey = (e) => e && (e.code === 11000 || /E11000/.test(e.message || ''));

/** Client-facing shape (adds secondsLeft for a pending check). */
function view(rec, now = new Date()) {
  if (!rec) return null;
  const o = typeof rec.toObject === 'function' ? rec.toObject() : { ...rec };
  o.id = String(o._id);
  if (o.status === 'pending_confirmation') o.secondsLeft = secondsLeft(o, now);
  return o;
}

const validCoords = (c) => c && Number.isFinite(Number(c.latitude)) && Number.isFinite(Number(c.longitude));

/** The SOS location: the one in the request, else the user's latest stored location. Never invented. */
async function resolveCoords(userId, location, now = new Date()) {
  if (validCoords(location)) {
    return {
      latitude: Number(location.latitude),
      longitude: Number(location.longitude),
      accuracy: Number.isFinite(Number(location.accuracy)) ? Number(location.accuracy) : null,
      timestamp: location.timestamp ? new Date(location.timestamp) : now,
      approximate: false,
    };
  }
  const last = await Location.findOne({ userId }).sort({ timestamp: -1 }).lean();
  if (last?.location?.coordinates) {
    return {
      latitude: last.location.coordinates[1],
      longitude: last.location.coordinates[0],
      accuracy: last.accuracy ?? null,
      timestamp: last.timestamp,
      approximate: true,
    };
  }
  throw new ApiError(400, 'A location is required: send location {latitude, longitude} with the SOS.');
}

async function findOpen(userId) {
  return SOSHistory.findOne({ user: userId, status: { $in: OPEN } }).sort({ createdAt: -1 });
}

async function activeJourneyId(userId, journeyId) {
  if (journeyId) {
    const j = await Journey.findOne({ _id: journeyId, userId, status: 'ACTIVE' }).select('_id').lean();
    if (j) return j._id;
  }
  const active = await Journey.findOne({ userId, status: 'ACTIVE' }).select('_id').lean();
  return active ? active._id : null;
}

/** Notifies contacts (SMS) and the user (push + in-app). Never throws. */
async function dispatchEscalation(rec) {
  try {
    const contacts = await EmergencyContact.find({ user: rec.user }).sort({ priority: 1, createdAt: -1 }).exec();
    // Contacts the phone already texted (a confirmed send) are not texted again; they still count as notified.
    const { alreadyTexted, toText } = splitBySmsReport(contacts, rec.clientSms);
    const sms = toText.length
      ? await smsService.sendSOSToSMSContacts({
          userId: rec.user,
          contacts: toText,
          coords: rec.coords,
          type: rec.type,
          reason: rec.reason,
          timestamp: rec.coords?.timestamp,
          triggeredAt: rec.triggeredAt,
          lateDelivery: Boolean(rec.lateDelivery),
          lateBySeconds: rec.lateBySeconds || 0,
        })
      : { sent: 0, failed: 0, reason: 'All contacts were already texted by the phone' };
    sms.skippedBecauseDeviceSent = alreadyTexted.length;
    await SOSHistory.updateOne(
      { _id: rec._id },
      { $set: { notifiedContacts: contacts.map((c) => c._id), 'metadata.sms': sms, 'metadata.contactCount': contacts.length } }
    );

    const when = formatIst(rec.triggeredAt || new Date());
    const lateNote = rec.lateDelivery ? ` It was triggered at ${when} and delivered ${formatLateBy(rec.lateBySeconds || 0)} late (no signal).` : '';
    if (rec.metadata?.silent) return; // duress: nothing may appear on the user's own phone
    await notificationService.notify({
      userId: rec.user,
      type: 'SOS',
      title: rec.lateDelivery ? 'Emergency SOS delivered late' : 'Emergency SOS sent',
      message: (contacts.length
        ? `Your emergency contacts (${contacts.length}) have been alerted with your location.`
        : 'SOS recorded, but you have no emergency contacts to alert. Add contacts in the app.') + lateNote,
      metadata: { sosId: String(rec._id), triggerSource: rec.triggerSource, lateDelivery: Boolean(rec.lateDelivery) },
      channelId: 'sos',
    });
  } catch (error) {
    logger.error(`[SOS] escalation dispatch failed for ${rec._id}`, error);
  }
}

/** The late-delivery fields for a request (see sos/sosLate.js). */
function lateFields(clientCreatedAt, now) {
  const d = decideLateness({ clientCreatedAt, now, lateAfterSeconds: cfg.sos.lateAfterSeconds, maxBackdateHours: cfg.sos.maxBackdateHours });
  return {
    triggeredAt: d.triggeredAt,
    clientCreatedAt: d.ignored || !clientCreatedAt ? null : d.triggeredAt,
    lateDelivery: d.late,
    lateBySeconds: d.lateBySeconds,
  };
}

/** What the phone reports about its own SMS attempt; only a confirmed 'sent' list suppresses a server text. */
function normaliseSms(s) {
  if (!s || typeof s !== 'object') return undefined;
  return {
    outcome: s.outcome || null,
    sentTo: Array.isArray(s.sentTo) ? s.sentTo.map(String).slice(0, 20) : [],
    total: Number.isFinite(Number(s.total)) ? Number(s.total) : 0,
    attemptedAt: s.attemptedAt ? new Date(s.attemptedAt) : null,
  };
}

class SOSService {
  /** Manual SOS. Active immediately; an existing pending check is escalated instead of duplicated. */
  // allowNoContacts / allowNoLocation: a Bluetooth-relayed SOS is kept for reference even when there is nobody to
  // alert or no position (services/relay/relayService.js). Ordinary requests are unchanged.
  async createManual(userId, { location, journeyId, reason, idempotencyKey, clientCreatedAt, clientSms, trigger, silent, allowNoContacts, allowNoLocation }, now = new Date()) {
    const quiet = trigger === 'DURESS' && Boolean(silent);
    if (idempotencyKey) {
      const same = await SOSHistory.findOne({ user: userId, idempotencyKey });
      if (same) return { record: view(same, now), duplicate: true };
    }

    const open = await findOpen(userId);
    if (open && open.status === 'pending_confirmation') {
      const escalated = await this.escalate(open._id, { by: trigger === 'NO_RESPONSE' ? 'timeout' : 'user', silent: quiet, clientSms, ...lateFields(clientCreatedAt, now) });
      return { record: view(escalated || open, now), duplicate: false, escalatedPending: true };
    }
    if (open && open.status === 'active' && !(open.metadata?.silent && !quiet)) {
      return { record: view(open, now), duplicate: true, alreadyActive: true };
    }

    const coords = await resolveCoords(userId, location, now).catch((e) => {
      if (allowNoLocation) return undefined;
      throw e;
    });
    const contacts = await EmergencyContact.countDocuments({ user: userId });
    if (contacts === 0 && !allowNoContacts) {
      throw new ApiError(400, 'No emergency contacts found. Add at least one emergency contact before sending an SOS.');
    }

    const late = lateFields(clientCreatedAt, now);
    let rec;
    try {
      rec = await SOSHistory.create({
        user: userId,
        journey: await activeJourneyId(userId, journeyId),
        coords,
        type: trigger === 'NO_RESPONSE' ? 'automatic' : 'manual',
        triggerSource: trigger || 'MANUAL',
        status: 'active',
        triggeredAt: late.triggeredAt,
        clientCreatedAt: late.clientCreatedAt,
        lateDelivery: late.lateDelivery,
        lateBySeconds: late.lateBySeconds,
        receivedAt: now,
        clientSms: normaliseSms(clientSms),
        escalatedAt: now,
        escalatedBy: trigger === 'NO_RESPONSE' ? 'timeout' : 'user',
        metadata: quiet ? { silent: true } : {},
        reason: reason || 'Manual SOS',
        idempotencyKey: idempotencyKey || undefined,
      });
    } catch (e) {
      if (isDuplicateKey(e) && idempotencyKey) {
        const same = await SOSHistory.findOne({ user: userId, idempotencyKey });
        if (same) return { record: view(same, now), duplicate: true };
      }
      throw e;
    }

    dispatchEscalation(rec); // fire and forget: the record is already safely stored
    return { record: view(rec, now), duplicate: false };
  }

  /**
   * Creates an "Are you safe?" check that auto-escalates at confirmBy.
   * @param {Object} p { trigger:'GEOFENCE'|'SHADOW_MODE', coords, journeyId?, h3Index?, riskLevel?, zoneId?, reason, idempotencyKey }
   * One prompt at a time. A geofence check is also held back by any open SOS. An arrival-time check is held back
   * only by an SOS already raised for THAT journey: an older, never-closed SOS must not silence later journeys.
   * @returns {Promise<Object|null>} the record, or null when one is already open / the key was used
   */
  async createSafetyCheck(userId, p, now = new Date()) {
    if (p.idempotencyKey) {
      const same = await SOSHistory.findOne({ user: userId, idempotencyKey: p.idempotencyKey });
      if (same) return view(same, now);
    }
    const blocked = p.trigger === 'SHADOW_MODE'
      ? (await SOSHistory.findOne({ user: userId, status: 'pending_confirmation' }))
        || (p.journeyId && (await SOSHistory.findOne({ user: userId, status: 'active', journey: p.journeyId })))
      : await findOpen(userId);
    if (blocked) return null;

    const confirmBy = confirmDeadline(now, cfg.sos.confirmSeconds);
    let rec;
    try {
      rec = await SOSHistory.create({
        user: userId,
        journey: p.journeyId || null,
        coords: p.coords,
        type: 'automatic',
        triggerSource: p.trigger,
        dangerZone: p.zoneId || null,
        riskLevel: p.riskLevel || null,
        status: 'pending_confirmation',
        confirmBy,
        triggeredAt: now,
        reason: p.reason || '',
        idempotencyKey: p.idempotencyKey || undefined,
        metadata: { h3Index: p.h3Index || null, confirmSeconds: cfg.sos.confirmSeconds },
      });
    } catch (e) {
      if (isDuplicateKey(e)) return null;
      throw e;
    }

    const isEta = p.trigger === 'SHADOW_MODE';
    notificationService
      .notify({
        userId,
        type: 'SAFETY_CHECK',
        title: isEta ? 'Are you okay?' : 'Are you safe?',
        message: isEta
          ? `You have not arrived by your expected time. Respond within ${cfg.sos.confirmSeconds} seconds or your contacts will be alerted.`
          : `You are in a ${String(p.riskLevel || 'high').toLowerCase()} risk area. Respond within ${cfg.sos.confirmSeconds} seconds or your contacts will be alerted.`,
        metadata: {
          sosId: String(rec._id),
          trigger: p.trigger,
          confirmBy: confirmBy.toISOString(),
          riskLevel: p.riskLevel || null,
        },
        channelId: 'safety-check',
        ttl: cfg.sos.confirmSeconds,
      })
      .catch((e) => logger.error('[SOS] safety-check notification failed', e));

    return view(rec, now);
  }

  /**
   * pending_confirmation -> active, atomically (so a user "Send SOS now" racing the deadline
   * escalates once). Returns the updated record, or null if it was no longer pending.
   */
  async escalate(sosId, { by, silent, clientSms, triggeredAt, clientCreatedAt, lateDelivery, lateBySeconds }, now = new Date()) {
    const set = { status: 'active', escalatedAt: now, escalatedBy: by, triggeredAt: triggeredAt || now, receivedAt: now };
    if (clientCreatedAt) Object.assign(set, { clientCreatedAt, lateDelivery: Boolean(lateDelivery), lateBySeconds: lateBySeconds || 0 });
    if (clientSms) set.clientSms = normaliseSms(clientSms);
    if (silent) set['metadata.silent'] = true;
    const rec = await SOSHistory.findOneAndUpdate(
      { _id: sosId, status: 'pending_confirmation' },
      { $set: set },
      { returnDocument: 'after' }
    );
    if (!rec) return null;
    logger.warn(`[SOS] ${rec._id} escalated (${by}) for user ${rec.user} (${rec.triggerSource})`);
    dispatchEscalation(rec);
    return rec;
  }

  /** User confirms they need help (the "Send SOS now" button). */
  async confirm(userId, sosId, now = new Date()) {
    const rec = await SOSHistory.findOne({ _id: sosId, user: userId });
    if (!rec) throw new ApiError(404, 'SOS not found.');
    if (rec.status === 'active') return { record: view(rec, now), duplicate: true };
    if (rec.status !== 'pending_confirmation') throw new ApiError(409, `This check is already ${rec.status}.`);
    const updated = await this.escalate(rec._id, { by: 'user' }, now);
    return { record: view(updated || (await SOSHistory.findById(rec._id)), now), duplicate: !updated };
  }

  /**
   * "I'm safe" for a pending check, or cancel for an active SOS. Idempotent: cancelling something
   * already closed returns it unchanged. Side effects of a cancelled PENDING check:
   *  - GEOFENCE: starts the cooldown around the cell where it was created
   *  - SHADOW_MODE: pushes the journey ETA out by extendMinutes (default 15)
   */
  async cancel(userId, sosId, { reason, extendMinutes } = {}, now = new Date()) {
    const rec = await SOSHistory.findOne({ _id: sosId, user: userId });
    if (!rec) throw new ApiError(404, 'SOS not found.');
    if (!OPEN.includes(rec.status)) return { record: view(rec, now), alreadyClosed: true };

    const wasPending = rec.status === 'pending_confirmation';
    const updated = await SOSHistory.findOneAndUpdate(
      { _id: rec._id, status: { $in: OPEN } },
      {
        $set: {
          status: 'cancelled',
          cancelledAt: now,
          cancelledBy: 'user',
          cancelReason: reason || (wasPending ? 'User confirmed they are safe' : 'Cancelled by user'),
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      return { record: view(await SOSHistory.findById(rec._id), now), alreadyClosed: true };
    }

    if (wasPending) {
      if (rec.triggerSource === 'GEOFENCE' && rec.metadata?.h3Index) {
        await UserGeofenceState.updateOne(
          { userId },
          { $set: { cooldownCell: rec.metadata.h3Index, cooldownUntil: new Date(now.getTime() + cfg.sos.cooldownMinutes * 60000) } }
        );
      }
      if (rec.triggerSource === 'SHADOW_MODE' && rec.journey) {
        const minutes = Math.min(Math.max(Number(extendMinutes) || cfg.eta.defaultExtendMinutes, 1), cfg.eta.maxExtendMinutes);
        await Journey.updateOne(
          { _id: rec.journey, userId, status: 'ACTIVE' },
          { $set: { expectedArrivalTime: new Date(now.getTime() + minutes * 60000) } }
        );
      }
    }
    return { record: view(updated, now), wasPending };
  }

  /** Cancels pending checks of a journey (ETA extended by the user, or journey ended / arrived). */
  async cancelPendingForJourney(journeyId, reason, now = new Date()) {
    const res = await SOSHistory.updateMany(
      { journey: journeyId, triggerSource: 'SHADOW_MODE', status: 'pending_confirmation' },
      { $set: { status: 'cancelled', cancelledAt: now, cancelledBy: 'system', cancelReason: reason } }
    );
    return res.modifiedCount || 0;
  }

  /** The user's open pending check (if any), for the in-app prompt and polling fallback. */
  async getPending(userId, now = new Date()) {
    const rec = await SOSHistory.findOne({ user: userId, status: 'pending_confirmation' }).sort({ createdAt: -1 });
    return rec ? view(rec, now) : null;
  }

  async getActive(userId, now = new Date()) {
    const rec = await SOSHistory.findOne({ user: userId, status: 'active', 'metadata.silent': { $ne: true } }).sort({ createdAt: -1 });
    return rec ? view(rec, now) : null;
  }

  async getSOSHistory(userId) {
    // a silent (duress) SOS stays out of the list while it is active
    const rows = await SOSHistory.find({ user: userId, $nor: [{ status: 'active', 'metadata.silent': true }] })
      .sort({ triggeredAt: -1 }).limit(100).populate('notifiedContacts').lean();
    return rows.map((r) => ({ ...r, id: String(r._id) }));
  }

  /**
   * Called every few seconds by the safety scheduler. Escalates pending checks whose deadline has
   * passed and closes active SOS records older than sos.activeMaxHours (they must not block new SOS forever).
   */
  async processDue(now = new Date(), limit = 25) {
    const due = await SOSHistory.find({ status: 'pending_confirmation', confirmBy: { $lte: now } })
      .sort({ confirmBy: 1 })
      .limit(limit)
      .select('_id')
      .lean();
    let escalated = 0;
    for (const { _id } of due) {
      try {
        if (await this.escalate(_id, { by: 'timeout' }, now)) escalated += 1;
      } catch (e) {
        logger.error(`[SOS] could not escalate ${_id}`, e);
      }
    }

    const cutoff = new Date(now.getTime() - cfg.sos.activeMaxHours * 3600000);
    const closed = await SOSHistory.updateMany(
      { status: 'active', escalatedAt: { $lte: cutoff } },
      { $set: { status: 'resolved', resolvedAt: now, 'metadata.autoResolved': true } }
    );
    return { escalated, autoResolved: closed.modifiedCount || 0 };
  }
}

module.exports = new SOSService();
module.exports.OPEN = OPEN;
