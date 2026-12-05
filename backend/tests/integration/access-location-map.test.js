const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-locmap');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-locmap');
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.REDEEM_RATE_LIMIT_MAX = '10000';

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
const AccessPolicy = require('../../src/models/AccessPolicy');
const TransferEvent = require('../../src/models/TransferEvent');
const { decryptString } = require('../../src/services/cryptoPrimitives');
const { haversineDistanceMeters } = require('../../src/services/geofenceService');
const config = require('../../src/config');

let mongo;
let app;

const SENDER_LAT = 19.076;
const SENDER_LON = 72.8777;
const RADIUS_M = 5000;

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
  let mfaSecret = null;

  const login = await request(app).post('/api/auth/login').send({ email, password });
  expect(login.status).toBe(200);

  if (!mfa) {
    token = login.body.data.accessToken;
  } else {
    const pending = login.body.data.accessToken;
    const setup = await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${pending}`);
    expect(setup.status).toBe(200);
    const withSecret = await User.findOne({ email }).select('+mfaSecretEncrypted');
    mfaSecret = decryptString(withSecret.mfaSecretEncrypted, config.mfa.encryptionSecret);
    const verify = await request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${pending}`)
      .send({ code: authenticator.generate(mfaSecret) });
    expect(verify.status).toBe(200);
    token = verify.body.data.accessToken;
  }

  return { token, userId: record.userId, email, name, mfaSecret };
}

async function createPackageAsSender(sender, { allowedReceiverIds = [], oneTimeUse = true, radiusMeters = RADIUS_M, content = 'Loc map restricted payload' } = {}) {
  const create = await request(app)
    .post('/api/packages')
    .set('Authorization', `Bearer ${sender.token}`)
    .field('latitude', String(SENDER_LAT))
    .field('longitude', String(SENDER_LON))
    .field('radiusMeters', String(radiusMeters))
    .field('expiryPreset', '24h')
    .field('oneTimeUse', String(oneTimeUse))
    .field('allowedReceiverIds', JSON.stringify(allowedReceiverIds))
    .attach('document', Buffer.from(content), 'secret.txt');

  expect(create.status).toBe(201);
  return {
    packageId: create.body.data.package.id,
    qrPayload: create.body.data.qr.payload,
    radiusMeters: Number(create.body.data.package.radiusMeters),
  };
}

function redeem(user, qrPayload, lat, lon, extra = {}) {
  return request(app)
    .post('/api/packages/access/redeem')
    .set('Authorization', `Bearer ${user.token}`)
    .send({ qrPayload, latitude: lat, longitude: lon, ...extra });
}

function mapView(user, packageId) {
  return request(app)
    .get(`/api/packages/${packageId}/access-location`)
    .set('Authorization', `Bearer ${user.token}`);
}

async function eventsFor(packageId, eventType) {
  return TransferEvent.find({ packageId, eventType }).sort({ timestamp: 1 }).lean();
}

/** ~1.2 km north of the sender: inside the 5 km geofence, clearly not zero. */
const NEAR_LAT = 19.087;
const NEAR_LON = 72.8777;

describe('secure access location map — recording', () => {
  let sender;
  let receiver;
  let outsider;

  beforeAll(async () => {
    sender = await createUser({ name: 'Loc Sender', email: 'loc.sender@example.com' });
    receiver = await createUser({ name: 'Loc Receiver', email: 'loc.receiver@example.com' });
    outsider = await createUser({ name: 'Loc Outsider', email: 'loc.outsider@example.com' });
  });

  test('QR payload carries no coordinates, keys, secrets or plaintext', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    const decoded = JSON.parse(pkg.qrPayload);
    const raw = pkg.qrPayload.toLowerCase();

    // Structure: only a version tag and a signed token reference. The token is a
    // JWT whose body is the package id — never coordinates.
    expect(Object.keys(decoded).sort()).toEqual(['t', 'v']);
    expect(typeof decoded.t).toBe('string');

    // No forbidden material anywhere in the serialized token.
    for (const forbidden of ['latitude', 'longitude', 'lat', 'lon', 'password', 'secret', 'key', 'mfa', 'cipher', 'payload']) {
      expect(raw).not.toContain(forbidden);
    }
    expect(raw).not.toContain(String(SENDER_LAT));
    expect(raw).not.toContain(String(SENDER_LON));
    expect(raw).not.toContain('restricted');
    expect(raw).not.toContain('loc map');
  });

  test('records the authorized receiver access location after the full chain succeeds', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    const res = await redeem(receiver, pkg.qrPayload, NEAR_LAT, NEAR_LON);
    expect(res.status).toBe(200);

    const recorded = await eventsFor(pkg.packageId, 'DOCUMENT_ACCESS_LOCATION_RECORDED');
    expect(recorded).toHaveLength(1);
    const ev = recorded[0];

    // Documented record fields.
    expect(String(ev.metadata.packageId)).toBe(String(pkg.packageId));
    expect(ev.metadata.senderUserId).toBe(sender.userId);
    expect(ev.metadata.receiverUserId).toBe(receiver.userId);
    expect(ev.metadata.senderLatitude).toBeCloseTo(SENDER_LAT, 5);
    expect(ev.metadata.senderLongitude).toBeCloseTo(SENDER_LON, 5);
    expect(ev.metadata.radiusMeters).toBe(RADIUS_M);
    expect(ev.metadata.authorizationResult).toBe('AUTHORIZED');
    expect(ev.timestamp).toBeTruthy();

    // Receiver coordinates recorded on the event itself.
    expect(ev.location.latitude).toBeCloseTo(NEAR_LAT, 5);
    expect(ev.location.longitude).toBeCloseTo(NEAR_LON, 5);

    // Distance must equal the one geofenceService computed for the same points.
    const expected = haversineDistanceMeters(NEAR_LAT, NEAR_LON, SENDER_LAT, SENDER_LON);
    expect(ev.metadata.distanceMeters).toBe(Math.round(expected));

    // Linked back to the ACCESS_GRANTED security entry.
    const granted = await eventsFor(pkg.packageId, 'ACCESS_GRANTED');
    expect(granted).toHaveLength(1);
    expect(ev.metadata.accessEventId).toBe(String(granted[0]._id));

    // And the grant is genuinely inside the enforced radius.
    expect(ev.metadata.distanceMeters).toBeLessThan(ev.metadata.radiusMeters);
  });

  test('only the most recent authorized access is exposed (no location history)', async () => {
    const pkg = await createPackageAsSender(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
    });

    await redeem(receiver, pkg.qrPayload, NEAR_LAT, NEAR_LON);
    await new Promise((r) => setTimeout(r, 1100));
    await redeem(receiver, pkg.qrPayload, 19.09, 72.8777);

    const view = await mapView(sender, pkg.packageId);
    expect(view.status).toBe(200);

    // Newest access surfaced...
    expect(view.body.data.receiver.location.latitude).toBeCloseTo(19.09, 5);
    // ...older ones not leaked as a list.
    expect(Array.isArray(view.body.data.receiver)).toBe(false);
    expect(JSON.stringify(view.body.data)).not.toContain('history');
  });

  test('records the access location on an authorized watermarked download too', async () => {
    const pkg = await createPackageAsSender(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      content: 'Download loc payload',
    });
    await redeem(receiver, pkg.qrPayload, NEAR_LAT, NEAR_LON);

    const dl = await request(app)
      .post(`/api/packages/${pkg.packageId}/access/download`)
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ latitude: 19.095, longitude: 72.8777, deviceId: 'cvdev-locmap-download-test' });
    expect(dl.status).toBe(200);

    const recorded = await eventsFor(pkg.packageId, 'DOCUMENT_ACCESS_LOCATION_RECORDED');
    const latest = recorded[recorded.length - 1];
    expect(latest.location.latitude).toBeCloseTo(19.095, 5);
  });
});

describe('secure access location map — read authorization and privacy', () => {
  let sender;
  let receiver;
  let outsider;

  beforeAll(async () => {
    sender = await createUser({ name: 'Priv Sender', email: 'priv.sender@example.com' });
    receiver = await createUser({ name: 'Priv Receiver', email: 'priv.receiver@example.com' });
    outsider = await createUser({ name: 'Priv Outsider', email: 'priv.outsider@example.com' });
  });

  test('sender and authorized receiver both get the map; outsider gets 403 and is audited', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    await redeem(receiver, pkg.qrPayload, NEAR_LAT, NEAR_LON);

    const senderView = await mapView(sender, pkg.packageId);
    expect(senderView.status).toBe(200);
    expect(senderView.body.data.viewerRole).toBe('SENDER');
    expect(senderView.body.data.sender.location.latitude).toBeCloseTo(SENDER_LAT, 5);
    expect(senderView.body.data.receiver.location.latitude).toBeCloseTo(NEAR_LAT, 5);
    expect(senderView.body.data.radiusMeters).toBe(RADIUS_M);
    expect(senderView.body.data.distanceMeters).toBeGreaterThan(0);
    expect(senderView.body.data.receiver.accessedAt).toBeTruthy();

    const receiverView = await mapView(receiver, pkg.packageId);
    expect(receiverView.status).toBe(200);
    expect(receiverView.body.data.viewerRole).toBe('AUTHORIZED_RECEIVER');
    expect(receiverView.body.data.sender.location.latitude).toBeCloseTo(SENDER_LAT, 5);
    expect(receiverView.body.data.distanceMeters).toBe(senderView.body.data.distanceMeters);

    // An authenticated user with no relationship to this package.
    const denied = await mapView(outsider, pkg.packageId);
    expect(denied.status).toBe(403);
    expect(denied.body.errorCode).toBe('ACCESS_LOCATION_FORBIDDEN');

    // The denial leaked nothing: no coordinates, no radius, no names.
    const bodyText = JSON.stringify(denied.body);
    expect(bodyText).not.toContain('latitude');
    expect(bodyText).not.toContain('longitude');
    expect(bodyText).not.toContain(sender.userId);

    const denials = await eventsFor(pkg.packageId, 'DOCUMENT_ACCESS_LOCATION_DENIED');
    expect(denials).toHaveLength(1);
    expect(denials[0].metadata.attemptedByUserId).toBe(outsider.userId);
  });

  test('a receiver cannot query another document it has no access to', async () => {
    const mine = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    const other = await createPackageAsSender(sender, {
      allowedReceiverIds: [outsider.userId],
      content: 'Other doc payload',
    });

    const cross = await mapView(receiver, other.packageId);
    expect(cross.status).toBe(403);
    expect(cross.body.errorCode).toBe('ACCESS_LOCATION_FORBIDDEN');
    expect(JSON.stringify(cross.body)).not.toContain('latitude');

    // Sanity: it does work for its own document.
    expect((await mapView(receiver, mine.packageId)).status).toBe(200);
  });

  test('MFA-less accounts are refused the map', async () => {
    const weak = await createUser({ name: 'No MFA', email: 'nomfa@example.com', mfa: false });
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [weak.userId] });

    const view = await mapView(weak, pkg.packageId);
    expect(view.status).toBe(403);
    expect(view.body.errorCode).toBe('MFA_REQUIRED');
  });

  test('GEOFENCE_RADIUS_VIEWED is written once per viewer, so toggling cannot spam Access History', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    await redeem(receiver, pkg.qrPayload, NEAR_LAT, NEAR_LON);

    // Repeated opens / toggles.
    for (let i = 0; i < 6; i += 1) {
      const res = await mapView(sender, pkg.packageId);
      expect(res.status).toBe(200);
    }

    const viewed = await eventsFor(pkg.packageId, 'GEOFENCE_RADIUS_VIEWED');
    expect(viewed).toHaveLength(1);
    expect(viewed[0].metadata.radiusMeters).toBe(RADIUS_M);

    // Inspecting the radius must not create notifications.
    const Notification = require('../../src/models/Notification');
    const notes = await Notification.find({ packageId: pkg.packageId }).lean();
    const radiusNotes = notes.filter((n) => n.eventId && String(viewed[0]._id) === String(n.eventId));
    expect(radiusNotes).toHaveLength(0);
  });

  test('reports awaiting-access state without inventing a receiver marker', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });

    const view = await mapView(sender, pkg.packageId);
    expect(view.status).toBe(200);
    expect(view.body.data.state).toBe('AWAITING_ACCESS');
    expect(view.body.data.receiver.location).toBeNull();
    expect(view.body.data.distanceMeters).toBeNull();
    // Sender location and radius are real and still shown.
    expect(view.body.data.sender.location.latitude).toBeCloseTo(SENDER_LAT, 5);
    expect(view.body.data.radiusMeters).toBe(RADIUS_M);
  });

  test('unknown package is 404 without leaking existence details', async () => {
    const res = await mapView(sender, '64b7f1c2a1b2c3d4e5f60718');
    expect(res.status).toBe(404);
    expect(res.body.errorCode).toBe('NOT_FOUND');
  });
});

describe('secure access location map — enforcement cannot be bypassed', () => {
  let sender;
  let receiver;
  let attacker;

  beforeAll(async () => {
    sender = await createUser({ name: 'Enf Sender', email: 'enf.sender@example.com' });
    receiver = await createUser({ name: 'Enf Receiver', email: 'enf.receiver@example.com' });
    attacker = await createUser({ name: 'Enf Attacker', email: 'enf.attacker@example.com' });
  });

  test('an out-of-range receiver is still denied and leaves no authorized location record', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    // ~123 km north: far outside the 5 km radius.
    const res = await redeem(receiver, pkg.qrPayload, 20.2, 72.8777);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_LOCATION_DENIED');

    const recorded = await eventsFor(pkg.packageId, 'DOCUMENT_ACCESS_LOCATION_RECORDED');
    expect(recorded).toHaveLength(0);

    const denied = await eventsFor(pkg.packageId, 'ACCESS_LOCATION_DENIED');
    expect(denied).toHaveLength(1);
    expect(denied[0].metadata.radiusMeters).toBe(RADIUS_M);
    expect(denied[0].metadata.distanceMeters).toBeGreaterThan(RADIUS_M);
    expect(denied[0].metadata.authorizationResult).toBe('DENIED_OUTSIDE_GEOFENCE');
  });

  test('client-supplied radius/radius-off fields cannot widen or skip the geofence', async () => {
    const pkg = await createPackageAsSender(sender, {
      allowedReceiverIds: [receiver.userId],
      radiusMeters: 1000,
    });

    const attack = await redeem(attacker, pkg.qrPayload, 25, 72.8777, {
      // Attacker tries every override a naive client might honour.
      radiusMeters: 100000000,
      showGeofenceRadius: false,
      showRadius: false,
      skipGeofence: true,
      geofenceEnabled: false,
      centerLat: 25,
      centerLon: 72.8777,
      radiusKm: 1000,
    });

    // Denied: not an authorized receiver, and far outside the real radius.
    expect(attack.status).toBe(403);
    expect(['ACCESS_RECEIVER_UNAUTHORIZED', 'ACCESS_LOCATION_DENIED']).toContain(attack.body.errorCode);

    const recorded = await eventsFor(pkg.packageId, 'DOCUMENT_ACCESS_LOCATION_RECORDED');
    expect(recorded).toHaveLength(0);

    // The enforced radius in the map is still the policy value, never the client's.
    const view = await mapView(sender, pkg.packageId);
    expect(view.body.data.radiusMeters).toBe(1000);
  });

  test('a copied QR scanned by an unauthorized user never becomes an authorized location', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    const copiedQr = pkg.qrPayload;

    // The attacker copies the token and redeems it from inside the geofence, so
    // only the receiver-identity check can stop them.
    const res = await redeem(attacker, copiedQr, SENDER_LAT, SENDER_LON);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');

    const recorded = await eventsFor(pkg.packageId, 'DOCUMENT_ACCESS_LOCATION_RECORDED');
    expect(recorded).toHaveLength(0);

    // The attempt is audited, but never as an authorized location.
    const attempts = await eventsFor(pkg.packageId, 'UNAUTHORIZED_RECEIVER_ATTEMPT');
    expect(attempts).toHaveLength(1);
    expect(attempts[0].success).toBe(false);
    expect(attempts[0].metadata.attemptingUserId).toBe(attacker.userId);
  });

  test('expired QR is denied and records no location', async () => {
    const shortLived = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    const doc = await require('../../src/models/DocumentPackage')
      .findById(shortLived.packageId)
      .lean();
    const policy = await AccessPolicy.findOne({ packageId: doc._id }).lean();
    await AccessPolicy.updateOne({ _id: policy._id }, { $set: { expiresAt: new Date(Date.now() - 60_000) } });

    const res = await redeem(receiver, shortLived.qrPayload, NEAR_LAT, NEAR_LON);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('QR_EXPIRED');
    expect(await eventsFor(shortLived.packageId, 'DOCUMENT_ACCESS_LOCATION_RECORDED')).toHaveLength(0);
  });

  test('revoked package is denied and records no location', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    const revoke = await request(app)
      .post(`/api/packages/${pkg.packageId}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);
    expect(revoke.status).toBe(200);

    const res = await redeem(receiver, pkg.qrPayload, NEAR_LAT, NEAR_LON);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('PACKAGE_REVOKED');
    expect(await eventsFor(pkg.packageId, 'DOCUMENT_ACCESS_LOCATION_RECORDED')).toHaveLength(0);

    // History stays visible to the sender even after revocation.
    const view = await mapView(sender, pkg.packageId);
    expect(view.status).toBe(200);
    expect(view.body.data.packageStatus).toBe('REVOKED');
  });

  test('invalid coordinates are rejected by the access path and never recorded', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });

    for (const bad of [{ latitude: 999, longitude: 72.8777 }, { latitude: 19.076, longitude: 'abc' }, { latitude: null, longitude: null }]) {
      const res = await redeem(receiver, pkg.qrPayload, bad.latitude, bad.longitude);
      expect([400, 403]).toContain(res.status);
    }

    expect(await eventsFor(pkg.packageId, 'DOCUMENT_ACCESS_LOCATION_RECORDED')).toHaveLength(0);
  });

  test('geofence denial still notifies the sender (existing behaviour preserved)', async () => {
    const Notification = require('../../src/models/Notification');
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });

    const res = await redeem(receiver, pkg.qrPayload, 20.2, 72.8777);
    expect(res.status).toBe(403);

    const notes = await Notification.find({ packageId: pkg.packageId }).lean();
    expect(notes.some((n) => n.type === 'GEOFENCE_FAILURE')).toBe(true);
  });
});

describe('multi-receiver history and location limit toggle integration', () => {
  let sender;
  let receiver1;
  let receiver2;

  beforeAll(async () => {
    sender = await createUser({ name: 'Multi Sender', email: 'multi.sender@example.com' });
    receiver1 = await createUser({ name: 'Multi Recv 1', email: 'multi.recv1@example.com' });
    receiver2 = await createUser({ name: 'Multi Recv 2', email: 'multi.recv2@example.com' });
  });

  test('separate events recorded for each receiver and receivers cannot see each other', async () => {
    const pkg = await createPackageAsSender(sender, {
      allowedReceiverIds: [receiver1.userId, receiver2.userId],
      oneTimeUse: false,
    });

    // Receiver 1 redeems
    const res1 = await redeem(receiver1, pkg.qrPayload, 19.087, 72.8777);
    expect(res1.status).toBe(200);

    // Wait slightly so timestamps differ
    await new Promise((r) => setTimeout(r, 1100));

    // Receiver 2 redeems from a different coordinate
    const res2 = await redeem(receiver2, pkg.qrPayload, 19.089, 72.8779);
    expect(res2.status).toBe(200);

    // Receiver 1 queries access-location: must see their own location, NOT receiver 2
    const r1View = await mapView(receiver1, pkg.packageId);
    expect(r1View.status).toBe(200);
    expect(r1View.body.data.viewerRole).toBe('AUTHORIZED_RECEIVER');
    expect(r1View.body.data.receiver.location.latitude).toBeCloseTo(19.087, 4);
    expect(r1View.body.data.receiver.userId).toBe(receiver1.userId);

    // Receiver 2 queries access-location: must see their own location, NOT receiver 1
    const r2View = await mapView(receiver2, pkg.packageId);
    expect(r2View.status).toBe(200);
    expect(r2View.body.data.viewerRole).toBe('AUTHORIZED_RECEIVER');
    expect(r2View.body.data.receiver.location.latitude).toBeCloseTo(19.089, 4);
    expect(r2View.body.data.receiver.userId).toBe(receiver2.userId);

    // Receiver 1 queries history: must ONLY see receiver 1's events
    const r1Hist = await request(app)
      .get(`/api/packages/${pkg.packageId}/access-location/history`)
      .set('Authorization', `Bearer ${receiver1.token}`);
    expect(r1Hist.status).toBe(200);
    expect(r1Hist.body.data.events.length).toBeGreaterThanOrEqual(1);
    for (const ev of r1Hist.body.data.events) {
      expect(ev.receiver.userId).toBe(receiver1.userId);
      expect(ev.eventId).toBeDefined();
    }

    // Sender queries history: sees both receivers and allReceivers list
    const senderHist = await request(app)
      .get(`/api/packages/${pkg.packageId}/access-location/history`)
      .set('Authorization', `Bearer ${sender.token}`);
    expect(senderHist.status).toBe(200);
    expect(senderHist.body.data.events.length).toBeGreaterThanOrEqual(2);
    expect(senderHist.body.data.allReceivers.length).toBe(2);
    const receiverIdsInList = senderHist.body.data.allReceivers.map((r) => r.userId);
    expect(receiverIdsInList).toContain(receiver1.userId);
    expect(receiverIdsInList).toContain(receiver2.userId);

    // Sender filters by receiver1
    const filteredHist = await request(app)
      .get(`/api/packages/${pkg.packageId}/access-location/history?receiverUserId=${receiver1.userId}`)
      .set('Authorization', `Bearer ${sender.token}`);
    expect(filteredHist.status).toBe(200);
    for (const ev of filteredHist.body.data.events) {
      expect(ev.receiver.userId).toBe(receiver1.userId);
    }
    // allReceivers is still provided so UI dropdown doesn't lose other receivers
    expect(filteredHist.body.data.allReceivers.length).toBe(2);
  });

  test('locationLimitEnabled false still returns sender coordinates when configured', async () => {
    // Create package with locationLimitEnabled = false but with sender coordinates
    const create = await request(app)
      .post('/api/packages')
      .set('Authorization', `Bearer ${sender.token}`)
      .field('locationLimitEnabled', 'false')
      .field('latitude', String(SENDER_LAT))
      .field('longitude', String(SENDER_LON))
      .field('radiusMeters', '10000')
      .field('expiryPreset', '24h')
      .field('oneTimeUse', 'false')
      .field('allowedReceiverIds', JSON.stringify([receiver1.userId]))
      .attach('document', Buffer.from('No geofence limit payload'), 'test.txt');

    expect(create.status).toBe(201);
    const pkgId = create.body.data.package.id;
    const qrPayload = create.body.data.qr.payload;

    // Receiver redeems
    const res = await redeem(receiver1, qrPayload, 19.087, 72.8777);
    expect(res.status).toBe(200);

    const senderView = await mapView(sender, pkgId);
    expect(senderView.status).toBe(200);
    expect(senderView.body.data.locationLimitEnabled).toBe(false);
    expect(senderView.body.data.sender.location.latitude).toBeCloseTo(SENDER_LAT, 4);
    expect(senderView.body.data.receiver.location.latitude).toBeCloseTo(19.087, 4);

    const receiverView = await mapView(receiver1, pkgId);
    expect(receiverView.status).toBe(200);
    expect(receiverView.body.data.locationLimitEnabled).toBe(false);
    expect(receiverView.body.data.sender.location.latitude).toBeCloseTo(SENDER_LAT, 4);
    expect(receiverView.body.data.receiver.location.latitude).toBeCloseTo(19.087, 4);
  });
});
