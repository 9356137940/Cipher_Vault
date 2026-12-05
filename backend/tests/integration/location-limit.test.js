const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-loclimit');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-loclimit');
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.REDEEM_RATE_LIMIT_MAX = '10000';

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
const AccessPolicy = require('../../src/models/AccessPolicy');
const TransferEvent = require('../../src/models/TransferEvent');
const Notification = require('../../src/models/Notification');
const { decryptString } = require('../../src/services/cryptoPrimitives');
const { haversineDistanceMeters } = require('../../src/services/geofenceService');
const config = require('../../src/config');

let mongo;
let app;

const SENDER_LAT = 19.076;
const SENDER_LON = 72.8777;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await mongoose.connect(process.env.MONGODB_URI);
  await fs.promises.mkdir(process.env.ENCRYPTED_STORAGE_PATH, { recursive: true });
  await fs.promises.mkdir(process.env.UPLOAD_TEMP_PATH, { recursive: true });
  app = createApp();
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

async function createUser({ name, email, password = 'CipherVault!Test1', mfa = true }) {
  const reg = await request(app).post('/api/auth/register').send({ name, email, password });
  expect(reg.status).toBe(201);
  const record = await User.findOne({ email }).lean();
  let token = null;

  const login = await request(app).post('/api/auth/login').send({ email, password });
  expect(login.status).toBe(200);

  if (!mfa) {
    token = login.body.data.accessToken;
  } else {
    const pending = login.body.data.accessToken;
    const setup = await request(app).post('/api/auth/mfa/setup').set('Authorization', `Bearer ${pending}`);
    expect(setup.status).toBe(200);
    const withSecret = await User.findOne({ email }).select('+mfaSecretEncrypted');
    const secret = decryptString(withSecret.mfaSecretEncrypted, config.mfa.encryptionSecret);
    const verify = await request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${pending}`)
      .send({ code: authenticator.generate(secret) });
    expect(verify.status).toBe(200);
    token = verify.body.data.accessToken;
  }

  return { token, userId: record.userId, email, name };
}

async function createPackage(sender, {
  allowedReceiverIds = [],
  oneTimeUse = true,
  locationLimitEnabled = true,
  radiusMeters = 5000,
  content = 'Location limit payload',
  lat = SENDER_LAT,
  lon = SENDER_LON,
} = {}) {
  const create = await request(app)
    .post('/api/packages')
    .set('Authorization', `Bearer ${sender.token}`)
    .field('locationLimitEnabled', String(locationLimitEnabled))
    .field('latitude', String(lat))
    .field('longitude', String(lon))
    .field('radiusMeters', String(radiusMeters))
    .field('expiryPreset', '24h')
    .field('oneTimeUse', String(oneTimeUse))
    .field('allowedReceiverIds', JSON.stringify(allowedReceiverIds))
    .attach('document', Buffer.from(content), 'secret.txt');

  return { status: create.status, body: create.body, user: sender };
}

function redeem(user, qrPayload, lat, lon, extra = {}) {
  return request(app)
    .post('/api/packages/access/redeem')
    .set('Authorization', `Bearer ${user.token}`)
    .send({ qrPayload, latitude: lat, longitude: lon, ...extra });
}

function mapView(user, packageId) {
  return request(app).get(`/api/packages/${packageId}/access-location`).set('Authorization', `Bearer ${user.token}`);
}

async function eventsFor(packageId, eventType) {
  return TransferEvent.find({ packageId, eventType }).sort({ timestamp: 1 }).lean();
}

describe('Location Limit ON', () => {
  let sender;
  let receiver;
  let attacker;

  beforeAll(async () => {
    sender = await createUser({ name: 'LL Sender', email: 'll.sender@example.com' });
    receiver = await createUser({ name: 'LL Receiver', email: 'll.receiver@example.com' });
    attacker = await createUser({ name: 'LL Attacker', email: 'll.attacker@example.com' });
  });

  test('server stores Location Limit ON with the chosen radius', async () => {
    const created = await createPackage(sender, { allowedReceiverIds: [receiver.userId], radiusMeters: 5000 });
    expect(created.status).toBe(201);

    const policy = await AccessPolicy.findOne({ packageId: created.body.data.package.id }).lean();
    expect(policy.locationLimitEnabled).toBe(true);
    expect(policy.radiusMeters).toBe(5000);
    expect(policy.latitude).toBeCloseTo(SENDER_LAT, 6);
    expect(policy.longitude).toBeCloseTo(SENDER_LON, 6);

    // Surfaced on the create response and the sender's package list.
    expect(created.body.data.package.locationLimitEnabled).toBe(true);
    const list = await request(app).get('/api/packages').set('Authorization', `Bearer ${sender.token}`);
    const row = list.body.data.packages.find((p) => String(p.id) === String(created.body.data.package.id));
    expect(row.locationLimitEnabled).toBe(true);
    expect(row.radiusMeters).toBe(5000);
  });

  test('QR payload carries no latitude, longitude, radius or secrets', async () => {
    const created = await createPackage(sender, { allowedReceiverIds: [receiver.userId], radiusMeters: 5000 });
    const qr = created.body.data.qr.payload;
    const raw = qr.toLowerCase();

    expect(Object.keys(JSON.parse(qr)).sort()).toEqual(['t', 'v']);
    for (const forbidden of ['latitude', 'longitude', 'radius', 'geofence', 'location', 'password', 'secret', 'key', 'mfa']) {
      expect(raw).not.toContain(forbidden);
    }
    expect(raw).not.toContain(String(SENDER_LAT));
    expect(raw).not.toContain(String(SENDER_LON));
    expect(raw).not.toContain('5000');
    expect(raw).not.toContain('location limit payload');
  });

  test('receiver inside the radius succeeds and records the access location', async () => {
    const created = await createPackage(sender, { allowedReceiverIds: [receiver.userId], radiusMeters: 5000 });
    const qr = created.body.data.qr.payload;

    // ~1.2 km north: inside.
    const res = await redeem(receiver, qr, 19.087, 72.8777);
    expect(res.status).toBe(200);
    expect(res.body.data.contentBase64).toBeTruthy();

    const recorded = await eventsFor(created.body.data.package.id, 'DOCUMENT_ACCESS_LOCATION_RECORDED');
    expect(recorded).toHaveLength(1);
    const ev = recorded[0];
    expect(ev.metadata.locationLimitEnabled).toBe(true);
    expect(ev.metadata.radiusMeters).toBe(5000);
    expect(ev.metadata.distanceMeters).toBe(
      Math.round(haversineDistanceMeters(19.087, 72.8777, SENDER_LAT, SENDER_LON))
    );
    expect(ev.metadata.distanceMeters).toBeLessThan(5000);

    const view = await mapView(sender, created.body.data.package.id);
    expect(view.status).toBe(200);
    expect(view.body.data.locationLimitEnabled).toBe(true);
    expect(view.body.data.radiusMeters).toBe(5000);
  });

  test('receiver outside the radius is denied, cannot decrypt, download, or get recorded', async () => {
    const created = await createPackage(sender, { allowedReceiverIds: [receiver.userId], radiusMeters: 5000 });
    const qr = created.body.data.qr.payload;
    const pkgId = created.body.data.package.id;
    const far = 20.2; // ~123 km away

    const res = await redeem(receiver, qr, far, 72.8777);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_LOCATION_DENIED');
    expect(res.body.data).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('contentBase64');

    // Cannot download either.
    const dl = await request(app)
      .post(`/api/packages/${pkgId}/access/download`)
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ latitude: far, longitude: 72.8777, deviceId: 'cvdev-loclimit-denied' });
    expect(dl.status).toBe(403);
    expect(dl.body.errorCode).toBe('ACCESS_LOCATION_DENIED');

    // No authorized location record, no grant, no decryption.
    expect(await eventsFor(pkgId, 'DOCUMENT_ACCESS_LOCATION_RECORDED')).toHaveLength(0);
    expect(await eventsFor(pkgId, 'ACCESS_GRANTED')).toHaveLength(0);
    expect(await eventsFor(pkgId, 'DOCUMENT_DECRYPTED')).toHaveLength(0);

    // Geofence audit carries the enforced radius, and the sender is notified.
    // Two denied attempts were made (redeem + download), so exactly two audit
    // entries — one per attempt, never more.
    const denied = await eventsFor(pkgId, 'ACCESS_LOCATION_DENIED');
    expect(denied).toHaveLength(2);
    for (const ev of denied) {
      expect(ev.success).toBe(false);
      expect(ev.reason).toBe('ACCESS_LOCATION_DENIED');
      expect(ev.metadata.radiusMeters).toBe(5000);
      expect(ev.metadata.distanceMeters).toBeGreaterThan(5000);
      expect(ev.metadata.authorizationResult).toBe('DENIED_OUTSIDE_GEOFENCE');
    }

    const notes = await Notification.find({ packageId: pkgId }).lean();
    expect(notes.some((n) => n.type === 'GEOFENCE_FAILURE')).toBe(true);
    // Notifications must not carry raw coordinates.
    expect(JSON.stringify(notes)).not.toContain(String(far));
  });

  test('LOCATION_POLICY_CREATED is audited once and carries no coordinates', async () => {
    const created = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
    const pkgId = created.body.data.package.id;

    const policyEvents = await eventsFor(pkgId, 'LOCATION_POLICY_CREATED');
    expect(policyEvents).toHaveLength(1);
    expect(policyEvents[0].metadata.locationLimitEnabled).toBe(true);
    expect(policyEvents[0].metadata.radiusMeters).toBe(5000);
    expect(JSON.stringify(policyEvents[0].metadata)).not.toContain(String(SENDER_LAT));

    // Reading the map does not create more of them.
    await mapView(sender, pkgId);
    await mapView(sender, pkgId);
    expect(await eventsFor(pkgId, 'LOCATION_POLICY_CREATED')).toHaveLength(1);
  });
});

describe('Location Limit OFF', () => {
  let sender;
  let receiver;
  let attacker;

  beforeAll(async () => {
    sender = await createUser({ name: 'LOFF Sender', email: 'loff.sender@example.com' });
    receiver = await createUser({ name: 'LOFF Receiver', email: 'loff.receiver@example.com' });
    attacker = await createUser({ name: 'LOFF Attacker', email: 'loff.attacker@example.com' });
  });

  test('package is created without any sender location', async () => {
    const created = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      locationLimitEnabled: false,
      lat: '',
      lon: '',
      radiusMeters: '',
    });
    expect(created.status).toBe(201);

    const policy = await AccessPolicy.findOne({ packageId: created.body.data.package.id }).lean();
    expect(policy.locationLimitEnabled).toBe(false);
    expect(policy.latitude).toBeNull();
    expect(policy.longitude).toBeNull();
    expect(policy.radiusMeters).toBeNull();
    expect(created.body.data.package.locationLimitEnabled).toBe(false);

    const createdEvents = await eventsFor(created.body.data.package.id, 'LOCATION_POLICY_CREATED');
    expect(createdEvents).toHaveLength(1);
    expect(createdEvents[0].metadata.locationLimitEnabled).toBe(false);
    expect(createdEvents[0].metadata.radiusMeters).toBeNull();
  });

  test('receiver far outside any former radius is NOT denied by geofence', async () => {
    const created = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      locationLimitEnabled: false,
      lat: '',
      lon: '',
      radiusMeters: '',
    });
    const res = await redeem(receiver, created.body.data.qr.payload, 20.2, 72.8777);
    expect(res.status).toBe(200);
    expect(res.body.data.contentBase64).toBeTruthy();

    // And no geofence denial was raised.
    expect(await eventsFor(created.body.data.package.id, 'ACCESS_LOCATION_DENIED')).toHaveLength(0);
  });

  test('every other security control still applies with the limit OFF', async () => {
    // Authorized receiver check.
    const own = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      locationLimitEnabled: false,
      lat: '', lon: '', radiusMeters: '',
    });
    const notAllowed = await redeem(attacker, own.body.data.qr.payload, 20.2, 72.8777);
    expect(notAllowed.status).toBe(403);
    expect(notAllowed.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');

    // Expiry.
    const forExpiry = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      locationLimitEnabled: false,
      lat: '', lon: '', radiusMeters: '',
    });
    await AccessPolicy.updateOne(
      { packageId: forExpiry.body.data.package.id },
      { $set: { expiresAt: new Date(Date.now() - 60_000) } }
    );
    const expired = await redeem(receiver, forExpiry.body.data.qr.payload, 20.2, 72.8777);
    expect(expired.status).toBe(403);
    expect(expired.body.errorCode).toBe('QR_EXPIRED');

    // Revocation.
    const forRevoke = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      locationLimitEnabled: false,
      lat: '', lon: '', radiusMeters: '',
    });
    await request(app)
      .post(`/api/packages/${forRevoke.body.data.package.id}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);
    const revoked = await redeem(receiver, forRevoke.body.data.qr.payload, 20.2, 72.8777);
    expect(revoked.status).toBe(403);
    expect(revoked.body.errorCode).toBe('PACKAGE_REVOKED');

    // One-time use.
    const forOnce = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: true,
      locationLimitEnabled: false,
      lat: '', lon: '', radiusMeters: '',
    });
    const first = await redeem(receiver, forOnce.body.data.qr.payload, 20.2, 72.8777);
    expect(first.status).toBe(200);
    const second = await redeem(receiver, forOnce.body.data.qr.payload, 20.2, 72.8777, {
      deviceId: 'cvdev-loclimit-different-device',
    });
    expect(second.status).toBe(403);
    expect(second.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');

    // Integrity still verified on the successful path.
    expect(await eventsFor(forOnce.body.data.package.id, 'DOCUMENT_DECRYPTED')).toHaveLength(1);
  });

  test('map reports the limit OFF and exposes no radius', async () => {
    const created = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      locationLimitEnabled: false,
      lat: '', lon: '', radiusMeters: '',
    });
    await redeem(receiver, created.body.data.qr.payload, 19.087, 72.8777);

    const view = await mapView(sender, created.body.data.package.id);
    expect(view.status).toBe(200);
    expect(view.body.data.locationLimitEnabled).toBe(false);
    // No radius at all — so the UI cannot draw a misleading circle.
    expect(view.body.data.radiusMeters).toBeNull();
    expect(view.body.data.sender.location).toBeNull();
    // The real authorized access is still recorded and visible.
    expect(view.body.data.receiver.location.latitude).toBeCloseTo(19.087, 5);
    expect(view.body.data.distanceMeters).toBeNull();

    const recorded = await eventsFor(created.body.data.package.id, 'DOCUMENT_ACCESS_LOCATION_RECORDED');
    expect(recorded).toHaveLength(1);
    expect(recorded[0].metadata.locationLimitEnabled).toBe(false);
    expect(recorded[0].metadata.radiusMeters).toBeNull();
    expect(recorded[0].metadata.distanceMeters).toBeNull();
  });
});

describe('client cannot override a stored location policy', () => {
  let sender;
  let receiver;
  let attacker;

  beforeAll(async () => {
    sender = await createUser({ name: 'Bypass Sender', email: 'bypass.sender@example.com' });
    receiver = await createUser({ name: 'Bypass Receiver', email: 'bypass.receiver@example.com' });
    attacker = await createUser({ name: 'Bypass Attacker', email: 'bypass.attacker@example.com' });
  });

  test('radius override / skipGeofence / locationLimitEnabled=false do not weaken an ON policy', async () => {
    const created = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      locationLimitEnabled: true,
      radiusMeters: 1000,
    });
    const qr = created.body.data.qr.payload;
    const pkgId = created.body.data.package.id;

    const attack = await redeem(receiver, qr, 20.2, 72.8777, {
      locationLimitEnabled: false,
      skipGeofence: true,
      geofenceEnabled: false,
      showRadius: false,
      radiusMeters: 999999999,
      radiusKm: 1000,
      centerLat: 20.2,
      centerLon: 72.8777,
      limit: 'off',
    });

    expect(attack.status).toBe(403);
    expect(attack.body.errorCode).toBe('ACCESS_LOCATION_DENIED');
    expect(await eventsFor(pkgId, 'DOCUMENT_ACCESS_LOCATION_RECORDED')).toHaveLength(0);

    // The stored policy is unchanged.
    const policy = await AccessPolicy.findOne({ packageId: pkgId }).lean();
    expect(policy.locationLimitEnabled).toBe(true);
    expect(policy.radiusMeters).toBe(1000);

    // And the map still reports the original radius, not the attacker's.
    const view = await mapView(sender, pkgId);
    expect(view.body.data.radiusMeters).toBe(1000);
    expect(view.body.data.locationLimitEnabled).toBe(true);
  });

  test('an unauthorized user with a copied QR is still denied when the limit is ON', async () => {
    const created = await createPackage(sender, { allowedReceiverIds: [receiver.userId], radiusMeters: 5000 });
    const res = await redeem(attacker, created.body.data.qr.payload, SENDER_LAT, SENDER_LON);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(await eventsFor(created.body.data.package.id, 'DOCUMENT_ACCESS_LOCATION_RECORDED')).toHaveLength(0);
  });

  test('another user cannot read this document access location', async () => {
    const created = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
    const res = await mapView(attacker, created.body.data.package.id);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_LOCATION_FORBIDDEN');
    expect(JSON.stringify(res.body)).not.toContain('latitude');
    expect(JSON.stringify(res.body)).not.toContain('5000');
  });
});

describe('location validation on package creation', () => {
  let sender;

  beforeAll(async () => {
    sender = await createUser({ name: 'Val Sender', email: 'val.sender@example.com' });
  });

  test.each([
    ['latitude above range', { lat: 145, lon: SENDER_LON, radiusMeters: 5000 }],
    ['latitude below range', { lat: -120, lon: SENDER_LON, radiusMeters: 5000 }],
    ['longitude above range', { lat: SENDER_LAT, lon: 220, radiusMeters: 5000 }],
    ['longitude below range', { lat: SENDER_LAT, lon: -220, radiusMeters: 5000 }],
    ['zero radius', { lat: SENDER_LAT, lon: SENDER_LON, radiusMeters: 0 }],
    ['negative radius', { lat: SENDER_LAT, lon: SENDER_LON, radiusMeters: -500 }],
    ['unreasonable radius', { lat: SENDER_LAT, lon: SENDER_LON, radiusMeters: 999999999 }],
    ['non-numeric radius', { lat: SENDER_LAT, lon: SENDER_LON, radiusMeters: 'abc' }],
    ['missing location', { lat: '', lon: '', radiusMeters: '' }],
    ['invalid location', { lat: 'abc', lon: 'abc', radiusMeters: 5000 }],
  ])('rejects %s when Location Limit is ON', async (_label, { lat, lon, radiusMeters }) => {
    const created = await createPackage(sender, {
      locationLimitEnabled: true,
      lat,
      lon,
      radiusMeters,
    });
    expect(created.status).toBe(400);
    expect(created.body.errorCode).toBe('VALIDATION_ERROR');
  });

  test('radius of exactly 1 m and exactly 100 km are accepted', async () => {
    const tiny = await createPackage(sender, {
      locationLimitEnabled: true, lat: SENDER_LAT, lon: SENDER_LON, radiusMeters: 1,
    });
    expect(tiny.status).toBe(201);

    const max = await createPackage(sender, {
      locationLimitEnabled: true, lat: SENDER_LAT, lon: SENDER_LON, radiusMeters: 100000,
    });
    expect(max.status).toBe(201);
    expect(max.body.data.package.radiusMeters).toBe(100000);
  });

  test('limit OFF does not require any location at all', async () => {
    const created = await createPackage(sender, {
      locationLimitEnabled: false, lat: '', lon: '', radiusMeters: '',
    });
    expect(created.status).toBe(201);
  });
});
