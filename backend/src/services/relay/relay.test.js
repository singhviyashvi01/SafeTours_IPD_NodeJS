const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const protocol = require('./relayProtocol');
const { createRelayService } = require('./relayService');
const cfg = require('../../config/relay.config');

const NOW = Date.parse('2026-12-11T10:00:00Z');
const pair = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = (key) => key.export({ type: 'spki', format: 'der' }).toString('base64');

function setup({ authority = '', mailerOn = false } = {}) {
  process.env.RELAY_AUTHORITY_NUMBER = authority;
  const server = pair();
  const keys = { load: () => ({ privateKey: server.privateKey, publicKey: server.publicKey, publicKeyB64: spki(server.publicKey) }) };
  const created = [];
  const updates = [];
  const cancelled = [];
  const mails = [];
  const records = new Map();
  const SOSHistory = {
    updateOne: async (filter, update) => updates.push({ filter, update }),
    findOne: async ({ user, idempotencyKey }) => records.get(`${user}:${idempotencyKey}`) || null,
    create: async (doc) => records.set(`${doc.user}:${doc.idempotencyKey}`, { _id: 'tomb', ...doc }),
  };
  const sosService = {
    createManual: async (userId, p) => {
      const k = `${userId}:${p.idempotencyKey}`;
      if (records.has(k)) return { record: records.get(k), duplicate: true };
      created.push({ userId, ...p });
      const rec = { _id: `sos${created.length}`, user: userId, status: 'active' };
      records.set(k, rec);
      return { record: rec, duplicate: false };
    },
    cancel: async (userId, id) => cancelled.push({ userId, id }),
  };
  const service = createRelayService({
    keys,
    User: { findById: (id) => ({ select: () => ({ lean: async () => ({ name: `User ${id}`, phone: '9000000001' }) }) }) },
    SOSHistory,
    EmergencyContact: { find: () => ({ lean: async () => [{ email: 'a@example.com', phone: '9000000002' }, { phone: '9000000003' }] }) },
    sosService,
    mailer: { configured: () => mailerOn, send: async (to) => mails.push(to) },
    now: () => NOW,
  });
  return { service, created, updates, cancelled, mails, records, server };
}

async function phone(service, userId = 'u1') {
  const device = pair();
  const identity = await service.register(userId, spki(device.publicKey));
  const signed = (content) => {
    const body = JSON.stringify(content);
    return { body, sig: protocol.sign(device.privateKey, body), cred: identity.cred, credSig: identity.credSig };
  };
  const alert = (extra = {}, hops = 2) => ({ ...signed({ id: 'alert-0001', at: NOW - 60000, lat: 19.07612, lng: 72.87771, acc: 12, kind: 'manual', ...extra }), hops });
  return { device, identity, signed, alert };
}

test('registration refuses anything that is not a P-256 public key', async () => {
  const { service } = setup();
  await assert.rejects(service.register('u1', 'not-a-key'), /P-256/);
});

test('the identity holds name, own number and authority number, and never the contacts', async () => {
  const { service } = setup({ authority: '98765 43210' });
  const { identity } = await phone(service);
  const cred = JSON.parse(identity.cred);
  assert.equal(cred.auth, '9876543210');
  assert.equal(cred.phone, '9000000001');
  assert.equal(identity.cred.includes('9000000002'), false);
});

test('112 and other short numbers are refused unless explicitly allowed', () => {
  assert.equal(cfg.authorityNumber({ RELAY_AUTHORITY_NUMBER: '112' }), '');
  assert.equal(cfg.authorityNumber({ RELAY_AUTHORITY_NUMBER: '112', RELAY_ALLOW_EMERGENCY_NUMBER: 'true' }), '112');
  assert.equal(cfg.authorityNumber({}), '');
});

test('a signed alert is stored once; further copies return the same record and a checkable receipt', async () => {
  const { service, created, server } = setup();
  const a = await phone(service);
  const first = await service.acceptAlert(a.alert());
  const second = await service.acceptAlert(a.alert());
  assert.equal(created.length, 1);
  assert.equal(created[0].idempotencyKey, 'alert-0001');
  assert.equal(created[0].userId, 'u1');
  assert.equal(second.duplicate, true);
  assert.equal(protocol.verify(server.publicKey, first.receipt.body, first.receipt.sig), true);
  assert.equal(JSON.parse(first.receipt.body).type, 'stored');
});

test('a changed location, a forged identity and a stale alert are all rejected', async () => {
  const { service, created } = setup();
  const a = await phone(service);
  const tampered = a.alert();
  tampered.body = tampered.body.replace('19.07612', '18.00000');
  await assert.rejects(service.acceptAlert(tampered), /bad_signature/);

  const stranger = setup();
  const b = await phone(stranger.service);
  await assert.rejects(service.acceptAlert(b.alert()), /unknown_identity/);

  await assert.rejects(service.acceptAlert(a.alert({ at: NOW - 25 * 3600000 })), /too_old/);
  assert.equal(created.length, 0);
});

test('contacts are emailed once, only those with an address, only when email is set up', async () => {
  const { service, mails } = setup({ mailerOn: true });
  const a = await phone(service);
  await service.acceptAlert(a.alert());
  await service.acceptAlert(a.alert());
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(mails, ['a@example.com']);
});

test('only the person who raised an alert can cancel it', async () => {
  const { service, cancelled } = setup();
  const a = await phone(service, 'u1');
  await service.acceptAlert(a.alert());
  const other = await phone(service, 'u2');
  await service.acceptReceipt(other.signed({ id: 'alert-0001', type: 'cancel', at: NOW }));
  assert.equal(cancelled.length, 0);
  await service.acceptReceipt(a.signed({ id: 'alert-0001', type: 'cancel', at: NOW }));
  assert.deepEqual(cancelled, [{ userId: 'u1', id: 'sos1' }]);
});

test('a cancel that arrives before the alert stops the alert from alerting anyone', async () => {
  const { service, created } = setup();
  const a = await phone(service);
  await service.acceptReceipt(a.signed({ id: 'alert-0001', type: 'cancel', at: NOW }));
  const out = await service.acceptAlert(a.alert());
  assert.equal(out.duplicate, true);
  assert.equal(created.length, 0);
});

test('"an authority was texted" is recorded on the SOS', async () => {
  const { service, updates } = setup();
  const gateway = await phone(service, 'gateway');
  await service.acceptReceipt(gateway.signed({ id: 'alert-0001', type: 'sms', at: NOW, hops: 2 }));
  assert.equal(updates.at(-1).update.$set['metadata.relay.authoritySms'].hops, 2);
});
