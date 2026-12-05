const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-revoke');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-revoke');
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.REDEEM_RATE_LIMIT_MAX = '10000';

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
const AccessPolicy = require('../../src/models/AccessPolicy');
const DocumentPackage = require('../../src/models/DocumentPackage');
const TransferEvent = require('../../src/models/TransferEvent');
const Notification = require('../../src/models/Notification');
const { decryptString } = require('../../src/services/cryptoPrimitives');
const config = require('../../src/config');

let mongo;
let app;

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

const PASSWORD = 'CipherVault!Test1';
const LAT = 19.076;
const LON = 72.8777;
const PLAINTEXT = 'Report body for revoke scenarios.';

async function createUser(name, email, { mfa = true } = {}) {
  const reg = await request(app).post('/api/auth/register').send({ name, email, password: PASSWORD });
  expect(reg.status).toBe(201);
  const user = reg.body.data.user;
  const login = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  let token = login.body.data.accessToken;
  if (mfa) {
    await request(app).post('/api/auth/mfa/setup').set('Authorization', `Bearer ${token}`);
    const row = await User.findOne({ email }).select('+mfaSecretEncrypted');
    const secret = decryptString(row.mfaSecretEncrypted, config.mfa.encryptionSecret);
    const verify = await request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: authenticator.generate(secret) });
    token = verify.body.data.accessToken;
  }
  return { ...user, token };
}

async function createPackage(sender, { allowedReceiverIds = [], oneTimeUse = false } = {}) {
  const create = await request(app)
    .post('/api/packages')
    .set('Authorization', `Bearer ${sender.token}`)
    .field('latitude', String(LAT))
    .field('longitude', String(LON))
    .field('radiusMeters', '5000')
    .field('expiryPreset', '24h')
    .field('oneTimeUse', String(oneTimeUse))
    .field('allowedReceiverIds', JSON.stringify(allowedReceiverIds))
    .attach('document', Buffer.from(PLAINTEXT), 'report.txt');
  expect(create.status).toBe(201);
  return { packageId: create.body.data.package.id, qrPayload: create.body.data.qr.payload };
}

function revoke(senderToken, packageId) {
  return request(app)
    .post(`/api/packages/${packageId}/revoke`)
    .set('Authorization', `Bearer ${senderToken}`);
}

function validate(token, body) {
  return request(app)
    .post('/api/packages/access/validate')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function redeem(token, body) {
  return request(app)
    .post('/api/packages/access/redeem')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function download(token, body) {
  return request(app)
    .post('/api/packages/access/download')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function notifications(token) {
  return request(app).get('/api/notifications?limit=100').set('Authorization', `Bearer ${token}`);
}

describe('Emergency Revoke and Security Notifications', () => {
  let sender;
  let receiverB;
  let receiverC;

  beforeAll(async () => {
    sender = await createUser('Revoke Sender', 'rv.sender@example.com', { mfa: false });
    receiverB = await createUser('Rahul Sharma', 'rv.b@example.com');
    receiverC = await createUser('Rahul Sharma', 'rv.c@example.com');
  });

  test('Scenario A — normal access succeeds and notifies the sender', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });

    const res = await redeem(receiverB.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(res.status).toBe(200);
    expect(res.body.data.contentBase64).toBeTruthy();

    const granted = await TransferEvent.findOne({ packageId: pkg.packageId, eventType: 'ACCESS_GRANTED' }).lean();
    expect(granted.success).toBe(true);

    const list = await notifications(sender.token);
    expect(list.status).toBe(200);
    const n = list.body.data.notifications.find((x) => String(x.packageId) === String(pkg.packageId));
    expect(n).toBeTruthy();
    expect(n.type).toBe('ACCESS_GRANTED');
    expect(n.actorUserId).toBe(receiverB.userId);
    expect(n.actorName).toBe('Rahul Sharma');
    expect(n.documentName).toBe('report.txt');
    expect(n.read).toBe(false);
    expect(n.eventId).toBeTruthy();
  });

  test('Scenario B — emergency revoke flips status and blocks every access surface', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });

    const action = await revoke(sender.token, pkg.packageId);
    expect(action.status).toBe(200);
    expect(action.body.data.status).toBe('REVOKED');

    const pkgRow = await DocumentPackage.findById(pkg.packageId).lean();
    const policy = await AccessPolicy.findOne({ packageId: pkg.packageId }).lean();
    expect(pkgRow.status).toBe('REVOKED');
    expect(policy.status).toBe('REVOKED');
    expect(policy.revokedAt).toBeTruthy();

    const body = { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON };
    const check = await validate(receiverB.token, body);
    expect(check.status).toBe(403);
    expect(check.body.errorCode).toBe('PACKAGE_REVOKED');

    const status = await request(app)
      .get(`/api/packages/${pkg.packageId}/status`)
      .set('Authorization', `Bearer ${sender.token}`);
    expect(status.body.data.status).toBe('REVOKED');
  });

  test('Scenario B2 — after revoke: validation, redeem and download are all denied', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    await revoke(sender.token, pkg.packageId);
    const body = { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON };

    const check = await validate(receiverB.token, body);
    expect(check.status).toBe(403);
    expect(check.body.errorCode).toBe('PACKAGE_REVOKED');

    const get = await redeem(receiverB.token, body);
    expect(get.status).toBe(403);
    expect(get.body.errorCode).toBe('PACKAGE_REVOKED');
    expect(JSON.stringify(get.body)).not.toContain('contentBase64');

    const dl = await download(receiverB.token, body);
    expect(dl.status).toBe(403);
    expect(dl.body.errorCode).toBe('PACKAGE_REVOKED');
    expect(dl.text).not.toContain('Report body');
    expect(dl.headers['content-disposition']).toBeUndefined();

    const denied = await TransferEvent.find({ packageId: pkg.packageId, eventType: 'ACCESS_DENIED' }).lean();
    expect(denied.length).toBeGreaterThanOrEqual(3);
    expect(denied.every((e) => e.success === false && e.reason === 'ACCESS_REVOKED')).toBe(true);
  });

  test('Scenario C — copied QR scanned after revoke is denied with ACCESS_REVOKED', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    const copiedQr = pkg.qrPayload; // User C copies the QR before revocation
    await revoke(sender.token, pkg.packageId);

    // User C is not an authorized receiver, so the receiver-ID check stops them
    // first — still ACCESS_DENIED with no plaintext released.
    const check = await validate(receiverC.token, {
      qrPayload: copiedQr,
      latitude: LAT,
      longitude: LON,
    });
    expect(check.status).toBe(403);
    expect(check.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');

    const dl = await download(receiverC.token, {
      qrPayload: copiedQr,
      latitude: LAT,
      longitude: LON,
    });
    expect(dl.status).toBe(403);
    expect(dl.text).not.toContain('Report body');

    // The authorized receiver holding the same copied-before-revoke QR is
    // blocked by the revocation check with ACCESS_REVOKED.
    const legit = await validate(receiverB.token, { qrPayload: copiedQr, latitude: LAT, longitude: LON });
    expect(legit.status).toBe(403);
    expect(legit.body.errorCode).toBe('PACKAGE_REVOKED');

    const denied = await TransferEvent.find({ packageId: pkg.packageId, eventType: 'ACCESS_DENIED' }).lean();
    expect(denied.length).toBeGreaterThanOrEqual(1);
    expect(denied[0].reason).toBe('ACCESS_REVOKED');

    const list = await notifications(sender.token);
    const revokedAlert = list.body.data.notifications.find(
      (n) => String(n.packageId) === String(pkg.packageId) && n.type === 'ACCESS_REVOKED'
    );
    expect(revokedAlert).toBeTruthy();
    expect(revokedAlert.severity).toBe('critical');
    expect(revokedAlert.reason).toBe('ACCESS_REVOKED');
  });

  test('Scenario C2 — a receiver who already redeemed loses Local AI access after revoke', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    const redeemRes = await redeem(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(redeemRes.status).toBe(200);

    // Before revoke the AI gate is open for this receiver (redemption event exists)
    const openBefore = await TransferEvent.findOne({
      packageId: pkg.packageId,
      actorId: (await User.findOne({ email: 'rv.b@example.com' }))._id,
      eventType: 'PACKAGE_REDEEMED',
      success: true,
    }).lean();
    expect(openBefore).toBeTruthy();

    await revoke(sender.token, pkg.packageId);

    // Local AI is refused with the revocation reason before any AI call happens
    const chat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiverB.token}`)
      .send({ packageId: pkg.packageId, question: 'summarise this' });
    expect(chat.status).toBe(403);
    expect(chat.body.errorCode).toBe('PACKAGE_REVOKED');

    const aiDenied = await TransferEvent.find({
      packageId: pkg.packageId,
      eventType: 'ACCESS_DENIED',
      'metadata.surface': 'local_ai',
    }).lean();
    expect(aiDenied.length).toBeGreaterThanOrEqual(1);
    expect(aiDenied[0].reason).toBe('ACCESS_REVOKED');
  });

  test('Scenario C3 — summary and index stay blocked after revoke, even with an AI service running', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    const redeemRes = await redeem(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(redeemRes.status).toBe(200);

    await revoke(sender.token, pkg.packageId);

    // A 403 here proves the revocation gate runs before the AI service is called
    // (an unreachable AI service would otherwise answer 503).
    const index = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiverB.token}`)
      .send({
        packageId: pkg.packageId,
        filename: 'report.txt',
        mimeType: 'text/plain',
        contentBase64: redeemRes.body.data.contentBase64,
      });
    expect(index.status).toBe(403);
    expect(index.body.errorCode).toBe('PACKAGE_REVOKED');

    const summary = await request(app)
      .get(`/api/ai/summary/${pkg.packageId}`)
      .set('Authorization', `Bearer ${receiverB.token}`);
    expect(summary.status).toBe(403);
    expect(summary.body.errorCode).toBe('PACKAGE_REVOKED');

    expect(
      await TransferEvent.find({ packageId: pkg.packageId, eventType: 'AI_SESSION_STARTED' }).lean()
    ).toHaveLength(0);
  });

  test('Scenario D — unauthorized receiver is denied and generates a security notification', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });

    const check = await validate(receiverC.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(check.status).toBe(403);
    expect(check.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');

    const dl = await download(receiverC.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(dl.status).toBe(403);
    expect(dl.text).not.toContain('Report body');

    const ai = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiverC.token}`)
      .send({
        packageId: pkg.packageId,
        filename: 'report.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from(PLAINTEXT).toString('base64'),
      });
    expect(ai.status).toBe(403);

    const list = await notifications(sender.token);
    const alert = list.body.data.notifications.find(
      (n) => String(n.packageId) === String(pkg.packageId) && n.type === 'UNAUTHORIZED_RECEIVER'
    );
    expect(alert).toBeTruthy();
    expect(alert.severity).toBe('critical');
    expect(alert.actorUserId).toBe(receiverC.userId);
    expect(alert.reason).toBe('ACCESS_RECEIVER_UNAUTHORIZED');

    const history = await TransferEvent.find({
      packageId: pkg.packageId,
      eventType: 'UNAUTHORIZED_RECEIVER_ATTEMPT',
    }).lean();
    expect(history.length).toBeGreaterThanOrEqual(1);
    expect(history[0].success).toBe(false);
  });

  test('Scenario E — expired QR notifies the sender', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    await AccessPolicy.updateOne(
      { packageId: pkg.packageId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );

    const res = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('QR_EXPIRED');

    const list = await notifications(sender.token);
    const alert = list.body.data.notifications.find(
      (n) => String(n.packageId) === String(pkg.packageId) && n.type === 'QR_EXPIRED'
    );
    expect(alert).toBeTruthy();
    expect(alert.reason).toBe('QR_EXPIRED');
  });

  test('Scenario F — download notifies the sender', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    const res = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(res.status).toBe(200);
    // Delivery is watermarked for the receiving account; the original body still ships.
    expect(res.text).toContain(PLAINTEXT);
    expect(res.text).toContain(`User ID: ${receiverB.userId}`);

    const list = await notifications(sender.token);
    const alert = list.body.data.notifications.find(
      (n) => String(n.packageId) === String(pkg.packageId) && n.type === 'DOWNLOAD'
    );
    expect(alert).toBeTruthy();
    expect(alert.actorUserId).toBe(receiverB.userId);
    expect(alert.documentName).toBe('report.txt');

    const downloadEvent = await TransferEvent.findOne({
      packageId: pkg.packageId,
      eventType: 'DOCUMENT_DOWNLOAD',
      success: true,
    }).lean();
    expect(alert.eventId).toBe(String(downloadEvent._id));
  });

  test('Scenario G — integrity failure blocks access and notifies the sender', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    await DocumentPackage.updateOne({ _id: pkg.packageId }, { $set: { sha256: '00'.repeat(32) } });

    const res = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('INTEGRITY_VERIFICATION_FAILED');
    expect(res.text).not.toContain('Report body');

    const list = await notifications(sender.token);
    const alert = list.body.data.notifications.find(
      (n) => String(n.packageId) === String(pkg.packageId) && n.type === 'INTEGRITY_FAILURE'
    );
    expect(alert).toBeTruthy();
    expect(alert.severity).toBe('critical');
  });

  test('geofence failure notifies the sender', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    const res = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: 28.6139,
      longitude: 77.209,
    });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_LOCATION_DENIED');

    const list = await notifications(sender.token);
    const alert = list.body.data.notifications.find(
      (n) => String(n.packageId) === String(pkg.packageId) && n.type === 'GEOFENCE_FAILURE'
    );
    expect(alert).toBeTruthy();
  });

  test('same-name unauthorized user cannot download and is notified', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    expect(receiverB.name).toBe(receiverC.name);
    expect(receiverB.userId).not.toBe(receiverC.userId);

    const denied = await download(receiverC.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(denied.status).toBe(403);
    expect(denied.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');

    const allowed = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(allowed.status).toBe(200);
  });

  test('only the sender is notified; receivers and outsiders see nothing', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    await download(receiverC.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });

    const receiverList = await notifications(receiverB.token);
    expect(
      receiverList.body.data.notifications.filter((n) => String(n.packageId) === String(pkg.packageId))
    ).toHaveLength(0);

    const outsiderList = await notifications(receiverC.token);
    expect(outsiderList.body.data.notifications).toHaveLength(0);

    const senderList = await notifications(sender.token);
    expect(senderList.body.data.notifications.some((n) => String(n.packageId) === String(pkg.packageId))).toBe(true);
  });

  test('notifications never expose document content or secrets', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    await download(receiverB.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    await download(receiverC.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });

    const list = await notifications(sender.token);
    const serialized = JSON.stringify(list.body.data);
    expect(serialized).not.toContain(PLAINTEXT);
    expect(serialized).not.toContain('contentBase64');
    expect(serialized).not.toContain('wrappedKey');
    expect(serialized).not.toContain('mfaSecretEncrypted');
    expect(serialized).not.toContain(pkg.qrPayload);

    const raw = await Notification.find({ packageId: pkg.packageId }).lean();
    expect(raw.length).toBeGreaterThan(0);
    for (const n of raw) {
      expect(n.title).not.toContain(PLAINTEXT);
      expect(n.message.length).toBeLessThanOrEqual(500);
    }
  });

  test('unread count and mark-read flow', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    await download(receiverC.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });

    const before = await notifications(sender.token);
    const unreadBefore = before.body.data.unreadCount;
    const target = before.body.data.notifications.find((n) => String(n.packageId) === String(pkg.packageId));
    expect(target.read).toBe(false);

    const marked = await request(app)
      .post(`/api/notifications/${target.id}/read`)
      .set('Authorization', `Bearer ${sender.token}`);
    expect(marked.status).toBe(200);
    expect(marked.body.data.notification.read).toBe(true);

    const afterOne = await notifications(sender.token);
    expect(afterOne.body.data.unreadCount).toBe(unreadBefore - 1);

    await request(app).post('/api/notifications/read-all').set('Authorization', `Bearer ${sender.token}`);
    const afterAll = await notifications(sender.token);
    expect(afterAll.body.data.unreadCount).toBe(0);
    expect(afterAll.body.data.notifications.every((n) => n.read)).toBe(true);
  });

  test('a user cannot read or mark another user notification', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    await download(receiverB.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });

    const list = await notifications(sender.token);
    const target = list.body.data.notifications.find((n) => String(n.packageId) === String(pkg.packageId));
    expect(target).toBeTruthy();

    const foreign = await request(app)
      .post(`/api/notifications/${target.id}/read`)
      .set('Authorization', `Bearer ${receiverC.token}`);
    expect(foreign.status).toBe(404);

    const unauth = await request(app).get('/api/notifications');
    expect(unauth.status).toBe(401);
  });

  test('revoking twice is safe and the second attempt still blocks', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    expect((await revoke(sender.token, pkg.packageId)).status).toBe(200);
    const second = await revoke(sender.token, pkg.packageId);
    expect(second.status).toBe(200);

    const res = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('PACKAGE_REVOKED');
  });

  test('a non-sender cannot revoke someone else package', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    const res = await revoke(receiverC.token, pkg.packageId);
    expect(res.status).toBe(404);

    const policy = await AccessPolicy.findOne({ packageId: pkg.packageId }).lean();
    expect(policy.revokedAt).toBeNull();

    const ok = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(ok.status).toBe(200);
  });
});
