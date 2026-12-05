const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-download');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-download');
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
const PLAINTEXT = 'Confidential Cipher Vault — authorized receiver document body.';

/**
 * Authorized delivery returns a receiver-specific watermarked copy, so the response
 * body is the original plaintext wrapped in a CONFIDENTIAL header/footer rather than
 * byte-identical to the stored file. This keeps the original "the file is intact"
 * intent while also proving the copy is marked for the requesting account and
 * carries no credential material.
 */
function expectWatermarkedText(text, { receiverName, receiverUserId }) {
  expect(text).toContain(PLAINTEXT);
  expect(text).toContain('CONFIDENTIAL');
  expect(text).toContain(`User ID: ${receiverUserId}`);
  expect(text).toContain(receiverName);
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

async function createPackage(sender, { allowedReceiverIds = [], oneTimeUse = true, content = PLAINTEXT } = {}) {
  const create = await request(app)
    .post('/api/packages')
    .set('Authorization', `Bearer ${sender.token}`)
    .field('latitude', String(LAT))
    .field('longitude', String(LON))
    .field('radiusMeters', '5000')
    .field('expiryPreset', '24h')
    .field('oneTimeUse', String(oneTimeUse))
    .field('allowedReceiverIds', JSON.stringify(allowedReceiverIds))
    .attach('document', Buffer.from(content), 'confidential.txt');
  expect(create.status).toBe(201);
  return {
    packageId: create.body.data.package.id,
    qrPayload: create.body.data.qr.payload,
  };
}

function download(token, body, disposition = 'attachment', deviceId = null) {
  const req = request(app)
    .post(`/api/packages/access/download?disposition=${disposition}`)
    .set('Authorization', `Bearer ${token}`);
  if (deviceId) req.set('X-Receiver-Device', deviceId);
  return req.send({ ...body, ...(deviceId ? { deviceId } : {}) });
}

function downloadById(token, packageId, body) {
  return request(app)
    .post(`/api/packages/${packageId}/access/download`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

async function downloadEvents(packageId, success) {
  return TransferEvent.find({ packageId, eventType: 'DOCUMENT_DOWNLOAD', success }).lean();
}

describe('Test 1 — authorized receiver download', () => {
  let sender;
  let receiverB;

  beforeAll(async () => {
    sender = await createUser('Download Sender', 'dl.sender@example.com', { mfa: false });
    receiverB = await createUser('Download Receiver B', 'dl.b@example.com');
  });

  test('authorized receiver validates, downloads, and the file is intact', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });

    const validation = await request(app)
      .post('/api/packages/access/validate')
      .set('Authorization', `Bearer ${receiverB.token}`)
      .send({ qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(validation.status).toBe(200);

    const res = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.headers['content-disposition']).toBe('attachment; filename="confidential_Watermarked.txt"');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expectWatermarkedText(res.text, { receiverName: receiverB.name, receiverUserId: receiverB.userId });

    // Response must not leak keys, storage paths or crypto material
    const headers = JSON.stringify(res.headers);
    expect(headers).not.toMatch(/wrappedKey|authTag|encryptedPayloadLocation/i);
    expect(headers).not.toContain(pkg.qrPayload);
  });

  test('package-scoped download route returns the same document', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId], oneTimeUse: false });
    const res = await downloadById(receiverB.token, pkg.packageId, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(res.status).toBe(200);
    expectWatermarkedText(res.text, { receiverName: receiverB.name, receiverUserId: receiverB.userId });
  });

  test('inline disposition is supported for viewing', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId], oneTimeUse: false });
    const res = await download(
      receiverB.token,
      { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON },
      'inline'
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe('inline; filename="confidential_Watermarked.txt"');
  });

  test('download does not require the package id in the route', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId], oneTimeUse: false });
    const res = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(res.status).toBe(200);
    expectWatermarkedText(res.text, { receiverName: receiverB.name, receiverUserId: receiverB.userId });
  });

  test('a QR that does not match the package id is rejected before decryption', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId], oneTimeUse: false });
    const other = await createPackage(sender, { allowedReceiverIds: [receiverB.userId], oneTimeUse: false });

    const res = await downloadById(receiverB.token, other.packageId, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('QR_INVALID');

    const otherPolicy = await AccessPolicy.findOne({ packageId: other.packageId }).lean();
    expect(otherPolicy.redeemedAt).toBeNull();
  });

  test('download requires MFA', async () => {
    const noMfa = await createUser('No MFA Downloader', 'dl.nomfa@example.com', { mfa: false });
    const pkg = await createPackage(sender, { allowedReceiverIds: [noMfa.userId], oneTimeUse: false });
    const res = await download(noMfa.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('MFA_REQUIRED');
  });

  test('download requires authentication', async () => {
    const res = await request(app)
      .post('/api/packages/access/download')
      .send({ qrPayload: 'x'.repeat(20), latitude: LAT, longitude: LON });
    expect(res.status).toBe(401);
    expect(res.body.errorCode).toBe('AUTH_UNAUTHORIZED');
  });
});

describe('Test 2 — unauthorized receiver (copied QR)', () => {
  let sender;
  let receiverB;
  let receiverC;

  beforeAll(async () => {
    sender = await createUser('Copy Download Sender', 'dlcopy.sender@example.com', { mfa: false });
    receiverB = await createUser('Copy Download B', 'dlcopy.b@example.com');
    receiverC = await createUser('Copy Download C', 'dlcopy.c@example.com');
  });

  test('User C copying User B QR cannot download via any endpoint', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    const stolenQr = pkg.qrPayload;

    const validation = await request(app)
      .post('/api/packages/access/validate')
      .set('Authorization', `Bearer ${receiverC.token}`)
      .send({ qrPayload: stolenQr, latitude: LAT, longitude: LON });
    expect(validation.status).toBe(403);
    expect(validation.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');

    const direct = await download(receiverC.token, {
      qrPayload: stolenQr,
      latitude: LAT,
      longitude: LON,
    });
    expect(direct.status).toBe(403);
    expect(direct.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(direct.text).not.toContain('Confidential');
    expect(direct.headers['content-disposition']).toBeUndefined();

    const directById = await downloadById(receiverC.token, pkg.packageId, {
      qrPayload: stolenQr,
      latitude: LAT,
      longitude: LON,
    });
    expect(directById.status).toBe(403);
    expect(directById.text).not.toContain('Confidential');

    // No decrypted material anywhere in the denied responses
    expect(JSON.stringify(direct.body)).not.toContain('contentBase64');
    expect(JSON.stringify(directById.body)).not.toContain('wrappedKey');
  });

  test('no Local AI processing can be triggered by the unauthorized user', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    const res = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiverC.token}`)
      .send({
        packageId: pkg.packageId,
        filename: 'confidential.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from(PLAINTEXT).toString('base64'),
      });
    expect(res.status).toBe(403);

    const denied = await TransferEvent.find({ packageId: pkg.packageId, eventType: 'AI_ACCESS_DENIED' }).lean();
    expect(denied).toHaveLength(1);
    expect(await TransferEvent.find({ packageId: pkg.packageId, eventType: 'AI_SESSION_STARTED' }).lean()).toHaveLength(0);
  });

  test('the package stays intact and downloadable by the real receiver', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiverB.userId] });
    await download(receiverC.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });

    const policy = await AccessPolicy.findOne({ packageId: pkg.packageId }).lean();
    expect(policy.redeemedAt).toBeNull();
    expect(policy.status).toBe('ACTIVE');

    const legit = await download(receiverB.token, {
      qrPayload: pkg.qrPayload,
      latitude: LAT,
      longitude: LON,
    });
    expect(legit.status).toBe(200);
    expectWatermarkedText(legit.text, { receiverName: receiverB.name, receiverUserId: receiverB.userId });
  });
});

describe('Tests 3, 4, 5, 6, 7 — security failures block download', () => {
  let sender;
  let receiver;

  beforeAll(async () => {
    sender = await createUser('Security Sender', 'dlsec.sender@example.com', { mfa: false });
    receiver = await createUser('Security Receiver', 'dlsec.receiver@example.com');
  });

  test('Test 3 — expired QR cannot be downloaded', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
    await AccessPolicy.updateOne(
      { packageId: pkg.packageId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );

    const res = await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('QR_EXPIRED');
    expect(res.text).not.toContain('Confidential');

    const denied = await downloadEvents(pkg.packageId, false);
    expect(denied[0].reason).toBe('QR_EXPIRED');
  });

  test('Test 4 — revoked access cannot be downloaded', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
    await request(app)
      .post(`/api/packages/${pkg.packageId}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);

    const res = await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('PACKAGE_REVOKED');

    const denied = await downloadEvents(pkg.packageId, false);
    expect(denied[0].reason).toBe('PACKAGE_REVOKED');
  });

  test('Test 5 — one-time-use download cannot be repeated', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: true });

    const first = await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(first.status).toBe(200);

    const second = await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(second.status).toBe(403);
    expect(second.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
    expect(second.text).not.toContain('Confidential');

    const denied = await downloadEvents(pkg.packageId, false);
    expect(denied[0].reason).toBe('PACKAGE_ALREADY_REDEEMED');
    expect(denied[0].metadata.oneTimeUseViolation).toBe(true);
    expect(await downloadEvents(pkg.packageId, true)).toHaveLength(1);
  });

  test('Test 5b — a redeemed package cannot be downloaded afterwards', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: true });
    const redeem = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(redeem.status).toBe(200);

    const res = await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
  });

  test('Test 5c — multi-use packages stay downloadable by the authorized receiver', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: false });
    const first = await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    const second = await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });

  test('Test 5d — the redeeming device can still save the document after viewing it', async () => {
    const sender = await createUser('Reaccess Sender', 'dlre.sender@example.com', { mfa: false });
    const receiver = await createUser('Reaccess Receiver', 'dlre.receiver@example.com');
    const otherReceiver = await createUser('Reaccess Receiver Two', 'dlre.receiver2@example.com');
    const DEVICE = 'cvdev-device-alpha-0001';

    const pkg = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId, otherReceiver.userId],
      oneTimeUse: true,
    });
    const coords = { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON };

    // 1. The receiver views the document inline: this consumes the one-time access.
    const viewed = await download(receiver.token, coords, 'inline', DEVICE);
    expect(viewed.status).toBe(200);
    expectWatermarkedText(viewed.text, { receiverName: receiver.name, receiverUserId: receiver.userId });

    const afterView = await AccessPolicy.findOne({ packageId: pkg.packageId }).lean();
    expect(afterView.status).toBe('REDEEMED');
    expect(afterView.redeemedByUserId).toBe(receiver.userId);
    expect(afterView.redeemedByDeviceId).toBe(DEVICE);

    // 2. The very same device can then save the file — this is the reported bug.
    const saved = await download(receiver.token, coords, 'attachment', DEVICE);
    expect(saved.status).toBe(200);
    expect(saved.headers['content-disposition']).toBe('attachment; filename="confidential_Watermarked.txt"');
    expectWatermarkedText(saved.text, { receiverName: receiver.name, receiverUserId: receiver.userId });

    // The second delivery must not consume the package a second time.
    const policy = await AccessPolicy.findOne({ packageId: pkg.packageId }).lean();
    expect(policy.redeemedByUserId).toBe(receiver.userId);
    expect(await TransferEvent.find({ packageId: pkg.packageId, eventType: 'PACKAGE_REDEEMED' }).lean()).toHaveLength(1);

    // 3. The same device cannot be used by a different authorized receiver.
    const otherOnSameDevice = await download(otherReceiver.token, coords, 'attachment', DEVICE);
    expect(otherOnSameDevice.status).toBe(403);
    expect(otherOnSameDevice.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
    expect(otherOnSameDevice.text).not.toContain('Confidential');
  });

  test('Test 5e — a different device cannot reuse a redeemed one-time package', async () => {
    const sender = await createUser('Device Sender', 'dldev.sender@example.com', { mfa: false });
    const receiver = await createUser('Device Receiver', 'dldev.receiver@example.com');

    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: true });
    const payload = { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON };

    const first = await download(receiver.token, payload, 'inline', 'cvdev-device-first-0001');
    expect(first.status).toBe(200);

    const otherDevice = await download(receiver.token, payload, 'attachment', 'cvdev-device-second-002');
    expect(otherDevice.status).toBe(403);
    expect(otherDevice.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
    expect(otherDevice.text).not.toContain('Confidential');

    const noDevice = await download(receiver.token, payload, 'attachment');
    expect(noDevice.status).toBe(403);
    expect(noDevice.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
  });

  test('Test 5f — redeem then save works on the same device, and revocation still wins', async () => {
    const sender = await createUser('Redeem Sender', 'dlrs.sender@example.com', { mfa: false });
    const receiver = await createUser('Redeem Receiver', 'dlrs.receiver@example.com');
    const DEVICE = 'cvdev-redeem-device-01';

    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: true });
    const payload = { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON, deviceId: DEVICE };

    const redeem = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send(payload);
    expect(redeem.status).toBe(200);

    const saved = await download(receiver.token, payload, 'attachment', DEVICE);
    expect(saved.status).toBe(200);
    expectWatermarkedText(saved.text, { receiverName: receiver.name, receiverUserId: receiver.userId });
    expect(await TransferEvent.find({ packageId: pkg.packageId, eventType: 'PACKAGE_REDEEMED' }).lean()).toHaveLength(1);

    // Emergency revoke beats the same-device allowance.
    await request(app)
      .post(`/api/packages/${pkg.packageId}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);

    const afterRevoke = await download(receiver.token, payload, 'attachment', DEVICE);
    expect(afterRevoke.status).toBe(403);
    expect(afterRevoke.body.errorCode).toBe('PACKAGE_REVOKED');
    expect(afterRevoke.text).not.toContain('Confidential');
  });

  test('Test 5g — a malformed device id grants no re-access', async () => {
    const sender = await createUser('BadDevice Sender', 'dlbd.sender@example.com', { mfa: false });
    const receiver = await createUser('BadDevice Receiver', 'dlbd.receiver@example.com');
    const DEVICE = 'cvdev-bad-device-00001';

    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: true });
    const payload = { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON };
    expect((await download(receiver.token, payload, 'inline', DEVICE)).status).toBe(200);

    const spoofed = await download(receiver.token, payload, 'attachment', 'short');
    expect(spoofed.status).toBe(403);
    expect(spoofed.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
  });

  test('Test 6 — geofence failure blocks download', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
    const res = await download(receiver.token, {
      qrPayload: pkg.qrPayload,
      latitude: 28.6139,
      longitude: 77.209,
    });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_LOCATION_DENIED');

    const denied = await downloadEvents(pkg.packageId, false);
    expect(denied[0].reason).toBe('ACCESS_LOCATION_DENIED');
  });

  test('Test 7 — integrity failure blocks download and releases no plaintext', async () => {
    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId] });
    await DocumentPackage.updateOne({ _id: pkg.packageId }, { $set: { sha256: '00'.repeat(32) } });

    const res = await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('INTEGRITY_VERIFICATION_FAILED');
    expect(res.text).not.toContain('Confidential');

    const denied = await downloadEvents(pkg.packageId, false);
    expect(denied[0].reason).toBe('INTEGRITY_VERIFICATION_FAILED');

    const stored = await DocumentPackage.findById(pkg.packageId).lean();
    expect(stored.status).toBe('ACTIVE');
    const policy = await AccessPolicy.findOne({ packageId: pkg.packageId }).lean();
    expect(policy.redeemedAt).toBeNull();
  });

  test('invalid QR is denied and recorded', async () => {
    const res = await download(receiver.token, {
      qrPayload: '{"v":1,"t":"not-a-valid-token"}',
      latitude: LAT,
      longitude: LON,
    });
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('QR_INVALID');

    const denied = await TransferEvent.find({
      eventType: 'DOCUMENT_DOWNLOAD',
      success: false,
      reason: 'QR_INVALID',
    }).lean();
    expect(denied.length).toBeGreaterThanOrEqual(1);
  });
});

describe('Test 8 — same-name users', () => {
  test('only the authorized same-name User ID can download', async () => {
    const sender = await createUser('Same Name Sender', 'dlsame.sender@example.com', { mfa: false });
    const rahulA = await createUser('Rahul Sharma', 'rahul.a@example.com');
    const rahulB = await createUser('Rahul Sharma', 'rahul.b@example.com');

    expect(rahulA.userId).not.toBe(rahulB.userId);

    const pkg = await createPackage(sender, { allowedReceiverIds: [rahulA.userId] });

    const denied = await download(rahulB.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(denied.status).toBe(403);
    expect(denied.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(denied.text).not.toContain('Confidential');

    const allowed = await download(rahulA.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    expect(allowed.status).toBe(200);
    expectWatermarkedText(allowed.text, { receiverName: rahulA.name, receiverUserId: rahulA.userId });

    // Both accounts share the display name, so the watermark must prove the copy was
    // issued to the authorized User ID and never to the unauthorized one.
    expect(allowed.text).toContain(`User ID: ${rahulA.userId}`);
    expect(allowed.text).not.toContain(`User ID: ${rahulB.userId}`);

    const deniedEvent = (await downloadEvents(pkg.packageId, false))[0];
    expect(deniedEvent.metadata.attemptingUserId).toBe(rahulB.userId);
    expect(deniedEvent.metadata.receiverUserId).toBe(rahulB.userId);
  });
});

describe('Access History for downloads', () => {
  test('successful and denied downloads are recorded with identity and reason', async () => {
    const sender = await createUser('History Download Sender', 'dlhist.sender@example.com', { mfa: false });
    const receiver = await createUser('History Download Receiver', 'dlhist.receiver@example.com');
    const attacker = await createUser('History Download Outsider', 'dlhist.outsider@example.com');

    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: false });

    await download(attacker.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });
    await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });

    const history = await request(app)
      .get('/api/audit?limit=200')
      .set('Authorization', `Bearer ${sender.token}`);
    expect(history.status).toBe(200);

    const events = history.body.data.events.filter(
      (e) => String(e.packageId) === String(pkg.packageId) && e.eventType === 'DOCUMENT_DOWNLOAD'
    );
    expect(events).toHaveLength(2);

    const allowed = events.find((e) => e.success);
    expect(allowed.actorUserId).toBe(receiver.userId);
    expect(allowed.actorEmail).toBe('dlhist.receiver@example.com');
    expect(allowed.metadata.receiverUserId).toBe(receiver.userId);
    expect(allowed.metadata.integrityVerified).toBe(true);
    expect(allowed.metadata.originalName).toBe('confidential.txt');
    expect(allowed.timestamp).toBeTruthy();

    const denied = events.find((e) => !e.success);
    expect(denied.reason).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(denied.actorUserId).toBe(attacker.userId);
    expect(denied.metadata.attemptingUserId).toBe(attacker.userId);

    // No document content or cryptographic material in the history payload
    const serialized = JSON.stringify(history.body.data.events);
    expect(serialized).not.toContain('Confidential Cipher Vault');
    expect(serialized).not.toContain('contentBase64');
    expect(serialized).not.toContain('wrappedKey');
    expect(serialized).not.toContain('mfaSecretEncrypted');
  });
});

describe('Local AI gating after download', () => {
  test('downloading keeps the AI index gate open for the authorized receiver only', async () => {
    const sender = await createUser('AI Download Sender', 'dlai.sender@example.com', { mfa: false });
    const receiver = await createUser('AI Download Receiver', 'dlai.receiver@example.com');
    const outsider = await createUser('AI Download Outsider', 'dlai.outsider@example.com');

    const pkg = await createPackage(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: false });
    await download(receiver.token, { qrPayload: pkg.qrPayload, latitude: LAT, longitude: LON });

    // The delivery records a redemption event, so the existing AI gate still passes
    const redeemed = await TransferEvent.findOne({
      packageId: pkg.packageId,
      actorId: (await User.findOne({ email: 'dlai.receiver@example.com' }))._id,
      eventType: 'PACKAGE_REDEEMED',
      success: true,
    }).lean();
    expect(redeemed).toBeTruthy();
    expect(redeemed.metadata.via).toBe('download');

    // An unauthorized receiver is still refused before any AI work
    const denied = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${outsider.token}`)
      .send({
        packageId: pkg.packageId,
        filename: 'confidential.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from(PLAINTEXT).toString('base64'),
      });
    expect(denied.status).toBe(403);
  });
});
