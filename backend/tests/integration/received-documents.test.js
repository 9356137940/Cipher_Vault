const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-received');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-received');
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.REDEEM_RATE_LIMIT_MAX = '10000';

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
const AccessPolicy = require('../../src/models/AccessPolicy');
const DocumentPackage = require('../../src/models/DocumentPackage');
const TransferEvent = require('../../src/models/TransferEvent');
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
const PLAINTEXT = 'Confidential Cipher Vault — received document body for the authorized receiver.';
const DEVICE = 'cvdev-received-device-0001';

/**
 * Delivery returns a receiver-specific watermarked copy, so the body is the stored
 * plaintext wrapped in a CONFIDENTIAL header/footer. The stored `originalName`
 * assertions elsewhere still pin the untouched original filename.
 */
function expectWatermarkedText(text, receiver) {
  expect(text).toContain(PLAINTEXT);
  expect(text).toContain('CONFIDENTIAL');
  expect(text).toContain(`User ID: ${receiver.userId}`);
  expect(text).toContain(receiver.name);
  expect(text).not.toContain(PASSWORD);
}

async function createUser(name, email, { mfa = true } = {}) {
  const reg = await request(app).post('/api/auth/register').send({ name, email, password: PASSWORD });
  expect(reg.status).toBe(201);
  const user = reg.body.data.user;

  let token = null;
  const login = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(login.status).toBe(200);
  token = login.body.data.accessToken;

  if (mfa) {
    await request(app).post('/api/auth/mfa/setup').set('Authorization', `Bearer ${token}`);
    const row = await User.findOne({ email }).select('+mfaSecretEncrypted');
    const secret = decryptString(row.mfaSecretEncrypted, config.mfa.encryptionSecret);
    const verify = await request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: authenticator.generate(secret) });
    expect(verify.status).toBe(200);
    token = verify.body.data.accessToken;
  }

  return { ...user, token };
}

async function createPackage(sender, { allowedReceiverIds = [], oneTimeUse = true } = {}) {
  const create = await request(app)
    .post('/api/packages')
    .set('Authorization', `Bearer ${sender.token}`)
    .field('latitude', String(LAT))
    .field('longitude', String(LON))
    .field('radiusMeters', '5000')
    .field('expiryPreset', '24h')
    .field('oneTimeUse', String(oneTimeUse))
    .field('allowedReceiverIds', JSON.stringify(allowedReceiverIds))
    .attach('document', Buffer.from(PLAINTEXT), 'Confidential_Report.txt');
  expect(create.status).toBe(201);
  return { packageId: create.body.data.package.id, qrPayload: create.body.data.qr.payload };
}

function received(token) {
  return request(app).get('/api/packages/received').set('Authorization', `Bearer ${token}`);
}

function deliverById(token, packageId, body, disposition = 'attachment') {
  const req = request(app)
    .post(`/api/packages/${packageId}/access/download?disposition=${disposition}`)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Receiver-Device', DEVICE);
  return req.send({ latitude: LAT, longitude: LON, deviceId: DEVICE, ...body });
}

describe('Received documents list', () => {
  let sender;
  let receiver;
  let stranger;
  let pkg;

  beforeAll(async () => {
    sender = await createUser('List Sender', 'rcvlist.sender@example.com', { mfa: false });
    receiver = await createUser('List Receiver', 'rcvlist.receiver@example.com');
    stranger = await createUser('List Stranger', 'rcvlist.stranger@example.com');
    pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
  });

  test('the authorized receiver sees the document with its real policy state', async () => {
    const res = await received(receiver.token);
    expect(res.status).toBe(200);

    const docs = res.body.data.documents;
    expect(docs).toHaveLength(1);

    const doc = docs[0];
    expect(String(doc.id)).toBe(String(pkg.packageId));
    expect(doc.originalName).toBe('Confidential_Report.txt');
    expect(doc.status).toBe('ACTIVE');
    expect(doc.senderEmail).toBe('rcvlist.sender@example.com');
    expect(doc.canView).toBe(true);
    expect(doc.canDownload).toBe(true);
    expect(doc.canAskAi).toBe(false);
    expect(doc.aiStatus).toBe('NOT_INDEXED');
    expect(doc.redeemedByYou).toBe(false);
    expect(doc.accessCount).toBe(0);
    expect(doc.lastAccessedAt).toBeNull();
  });

  test('the list never exposes keys, storage paths or the QR token', async () => {
    const res = await received(receiver.token);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toMatch(/wrappedKey|authTag|encryptedPayloadLocation|qrTokenHash|hmac|iv"/i);
    expect(serialized).not.toContain(pkg.qrPayload);
    expect(serialized).not.toContain(PLAINTEXT);
  });

  test('a user who is not an authorized receiver gets an empty list', async () => {
    const res = await received(stranger.token);
    expect(res.status).toBe(200);
    expect(res.body.data.documents).toHaveLength(0);
  });

  test('the sender does not receive their own package as a received document', async () => {
    const res = await received(sender.token);
    expect(res.body.data.documents).toHaveLength(0);
  });

  test('the list requires authentication', async () => {
    const res = await request(app).get('/api/packages/received');
    expect(res.status).toBe(401);
  });

  test('a revoked document is listed as revoked and blocked', async () => {
    const revocable = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
    await request(app)
      .post(`/api/packages/${revocable.packageId}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);

    const res = await received(receiver.token);
    const doc = res.body.data.documents.find((d) => String(d.id) === String(revocable.packageId));
    expect(doc.status).toBe('REVOKED');
    expect(doc.canDownload).toBe(false);
    expect(doc.blockedReason).toBe('PACKAGE_REVOKED');
  });

  test('an expired document is listed as expired and blocked', async () => {
    const expiring = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
    await AccessPolicy.updateOne(
      { packageId: expiring.packageId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );

    const res = await received(receiver.token);
    const doc = res.body.data.documents.find((d) => String(d.id) === String(expiring.packageId));
    expect(doc.status).toBe('EXPIRED');
    expect(doc.canDownload).toBe(false);
    expect(doc.blockedReason).toBe('QR_EXPIRED');
  });

  test('a one-time package consumed by another receiver is blocked for this receiver', async () => {
    const other = await createUser('List Receiver Two', 'rcvlist.receiver2@example.com');
    const shared = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId, other.userId],
      oneTimeUse: true,
    });

    const first = await deliverById(other.token, shared.packageId, {});
    expect(first.status).toBe(200);

    const res = await received(receiver.token);
    const doc = res.body.data.documents.find((d) => String(d.id) === String(shared.packageId));
    expect(doc.status).toBe('REDEEMED');
    expect(doc.canDownload).toBe(false);
    expect(doc.blockedReason).toBe('PACKAGE_ALREADY_REDEEMED');
    expect(doc.redeemedByYou).toBe(false);
  });
});

describe('Delivery from the received documents list', () => {
  let sender;
  let receiver;
  let stranger;
  let pkg;

  beforeAll(async () => {
    sender = await createUser('Deliver Sender', 'rcvdel.sender@example.com', { mfa: false });
    receiver = await createUser('Deliver Receiver', 'rcvdel.receiver@example.com');
    stranger = await createUser('Deliver Stranger', 'rcvdel.stranger@example.com');
    pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: false });
  });

  test('the authorized receiver downloads the real file with the original filename', async () => {
    const res = await deliverById(receiver.token, pkg.packageId, {}, 'attachment');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.headers['content-disposition']).toBe('attachment; filename="Confidential_Report_Watermarked.txt"');
    // The watermarked body is longer than the stored original, so length must match
    // the bytes actually delivered rather than the pre-watermark plaintext.
    expect(res.headers['content-length']).toBe(String(Buffer.byteLength(res.text)));
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expectWatermarkedText(res.text, receiver);
  });

  test('inline disposition previews without changing the filename', async () => {
    const preview = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
    });
    const res = await deliverById(receiver.token, preview.packageId, {}, 'inline');
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe('inline; filename="Confidential_Report_Watermarked.txt"');
    expectWatermarkedText(res.text, receiver);
  });

  test('an unauthorized user calling the API directly is denied with no bytes', async () => {
    const stolen = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: false });

    const res = await deliverById(stranger.token, stolen.packageId, {});

    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(res.text).not.toContain('Confidential');
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.headers['content-type']).toContain('application/json');

    // The attempt is recorded, and the real receiver is unaffected.
    const denied = await TransferEvent.find({
      packageId: stolen.packageId,
      eventType: 'UNAUTHORIZED_RECEIVER_ATTEMPT',
      success: false,
    }).lean();
    expect(denied).toHaveLength(1);
    expect(denied[0].metadata.surface).toBe('received_documents');
    expect(denied[0].metadata.attemptingUserId).toBe(stranger.userId);

    const legit = await deliverById(receiver.token, stolen.packageId, {});
    expect(legit.status).toBe(200);
    expectWatermarkedText(legit.text, receiver);
  });

  test('an unauthorized user cannot trigger Local AI processing', async () => {
    const pkgId = (
      await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: false })
    ).packageId;

    const res = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${stranger.token}`)
      .send({
        packageId: pkgId,
        filename: 'Confidential_Report.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from(PLAINTEXT).toString('base64'),
      });
    expect(res.status).toBe(403);

    const denied = await TransferEvent.find({ packageId: pkgId, eventType: 'AI_ACCESS_DENIED' }).lean();
    expect(denied).toHaveLength(1);
  });

  test('MFA is still required for list-based delivery', async () => {
    const noMfa = await createUser('Deliver No MFA', 'rcvdel.nomfa@example.com', { mfa: false });
    const target = await createPackage(sender, { allowedReceiverIds: [noMfa.userId], oneTimeUse: false });

    const res = await deliverById(noMfa.token, target.packageId, {});
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('MFA_REQUIRED');
  });

  test('geofence failure blocks list-based delivery', async () => {
    const target = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: false });

    const res = await request(app)
      .post(`/api/packages/${target.packageId}/access/download`)
      .set('Authorization', `Bearer ${receiver.token}`)
      .set('X-Receiver-Device', DEVICE)
      .send({ latitude: 28.6139, longitude: 77.209, deviceId: DEVICE });

    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_LOCATION_DENIED');
    expect(res.text).not.toContain('Confidential');
  });

  test('integrity failure blocks list-based delivery and consumes nothing', async () => {
    const target = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: true });
    await DocumentPackage.updateOne({ _id: target.packageId }, { $set: { sha256: '00'.repeat(32) } });

    const res = await deliverById(receiver.token, target.packageId, {});
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('INTEGRITY_VERIFICATION_FAILED');
    expect(res.text).not.toContain('Confidential');

    const policy = await AccessPolicy.findOne({ packageId: target.packageId }).lean();
    expect(policy.redeemedAt).toBeNull();
  });

  test('a revoked document is refused on the list path and the old QR too', async () => {
    const target = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: false });
    await request(app)
      .post(`/api/packages/${target.packageId}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);

    const viaList = await deliverById(receiver.token, target.packageId, {});
    expect(viaList.status).toBe(403);
    expect(viaList.body.errorCode).toBe('PACKAGE_REVOKED');

    const viaQr = await request(app)
      .post('/api/packages/access/download')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ qrPayload: target.qrPayload, latitude: LAT, longitude: LON, deviceId: DEVICE });
    expect(viaQr.status).toBe(403);
    expect(viaQr.body.errorCode).toBe('PACKAGE_REVOKED');
  });

  test('an unknown package id is rejected without leaking whether it exists', async () => {
    const res = await deliverById(receiver.token, '000000000000000000000000', {});
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
  });
});

describe('Download history, notifications and one-time semantics', () => {
  let sender;
  let receiver;
  let pkg;

  beforeAll(async () => {
    sender = await createUser('History List Sender', 'rcvhist.sender@example.com', { mfa: false });
    receiver = await createUser('History List Receiver', 'rcvhist.receiver@example.com');
    pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: true });
  });

  test('a successful delivery is recorded as DOCUMENT_DOWNLOAD → ALLOWED for the sender', async () => {
    const res = await deliverById(receiver.token, pkg.packageId, {});
    expect(res.status).toBe(200);

    const history = await request(app)
      .get('/api/audit?limit=200')
      .set('Authorization', `Bearer ${sender.token}`);
    const events = history.body.data.events.filter(
      (e) => String(e.packageId) === String(pkg.packageId) && e.eventType === 'DOCUMENT_DOWNLOAD'
    );
    expect(events).toHaveLength(1);

    const allowed = events[0];
    expect(allowed.success).toBe(true);
    expect(allowed.actorUserId).toBe(receiver.userId);
    expect(allowed.timestamp).toBeTruthy();
    expect(allowed.metadata.receiverUserId).toBe(receiver.userId);
    expect(allowed.metadata.originalName).toBe('Confidential_Report.txt');
    expect(allowed.metadata.integrityVerified).toBe(true);
    expect(allowed.metadata.reAccess).toBe(false);

    const serialized = JSON.stringify(history.body.data.events);
    expect(serialized).not.toContain(PLAINTEXT);
    expect(serialized).not.toContain('wrappedKey');

    const notes = await request(app).get('/api/notifications').set('Authorization', `Bearer ${sender.token}`);
    const download = notes.body.data.notifications.find((n) => n.type === 'DOWNLOAD');
    expect(download).toBeTruthy();
    expect(download.packageId).toBe(String(pkg.packageId));
    expect(JSON.stringify(notes.body)).not.toContain(PLAINTEXT);
  });

  test('the list reflects the recorded access after delivery', async () => {
    const res = await received(receiver.token);
    const doc = res.body.data.documents.find((d) => String(d.id) === String(pkg.packageId));
    expect(doc.status).toBe('REDEEMED');
    expect(doc.accessCount).toBe(1);
    expect(doc.lastAccessedAt).toBeTruthy();
    expect(doc.redeemedByYou).toBe(true);
  });

  test('the same device can save the file again, another device cannot', async () => {
    const sameDevice = await deliverById(receiver.token, pkg.packageId, {});
    expect(sameDevice.status).toBe(200);
    expectWatermarkedText(sameDevice.text, receiver);

    const otherDevice = await request(app)
      .post(`/api/packages/${pkg.packageId}/access/download`)
      .set('Authorization', `Bearer ${receiver.token}`)
      .set('X-Receiver-Device', 'cvdev-other-device-002')
      .send({ latitude: LAT, longitude: LON, deviceId: 'cvdev-other-device-002' });
    expect(otherDevice.status).toBe(403);
    expect(otherDevice.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');

    expect(await TransferEvent.find({ packageId: pkg.packageId, eventType: 'PACKAGE_REDEEMED' }).lean()).toHaveLength(1);
  });
});
