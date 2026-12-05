const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-authz');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-authz');
// This suite performs many authenticated calls; keep production throttles intact outside tests.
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

async function createPackageAsSender(sender, { allowedReceiverIds = [], content = 'Restricted Cipher Vault payload', oneTimeUse = true } = {}) {
  const create = await request(app)
    .post('/api/packages')
    .set('Authorization', `Bearer ${sender.token}`)
    .field('latitude', '19.076')
    .field('longitude', '72.8777')
    .field('radiusMeters', '5000')
    .field('expiryPreset', '24h')
    .field('oneTimeUse', String(oneTimeUse))
    .field('allowedReceiverIds', JSON.stringify(allowedReceiverIds))
    .attach('document', Buffer.from(content), 'secret.txt');

  expect(create.status).toBe(201);
  return {
    packageId: create.body.data.package.id,
    qrPayload: create.body.data.qr.payload,
    savedAllowedReceiverIds: create.body.data.package.allowedReceiverIds,
  };
}

function redeem(user, qrPayload, lat = 19.076, lon = 72.8777) {
  return request(app)
    .post('/api/packages/access/redeem')
    .set('Authorization', `Bearer ${user.token}`)
    .send({ qrPayload, latitude: lat, longitude: lon });
}

function validate(user, qrPayload, lat = 19.076, lon = 72.8777) {
  return request(app)
    .post('/api/packages/access/validate')
    .set('Authorization', `Bearer ${user.token}`)
    .send({ qrPayload, latitude: lat, longitude: lon });
}

async function eventsFor(packageId, eventType) {
  return TransferEvent.find({ packageId, eventType }).sort({ timestamp: 1 }).lean();
}

describe('authorized receiver selection', () => {
  let sender;
  let receiverB;
  let receiverC;

  beforeAll(async () => {
    sender = await createUser({ name: 'Sender One', email: 'authz.sender@example.com', mfa: false });
    receiverB = await createUser({ name: 'Receiver B', email: 'authz.b@example.com' });
    receiverC = await createUser({ name: 'Receiver C', email: 'authz.c@example.com' });
  });

  test('stores the selected unique User IDs in the access policy', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiverB.userId] });
    const policy = await AccessPolicy.findOne({ packageId: pkg.packageId }).lean();
    expect(policy.allowedReceiverIds).toEqual([receiverB.userId]);
    expect(pkg.savedAllowedReceiverIds).toEqual([receiverB.userId]);
  });

  test('supports multiple authorized receivers', async () => {
    const pkg = await createPackageAsSender(sender, {
      allowedReceiverIds: [receiverB.userId, receiverC.userId],
    });
    const policy = await AccessPolicy.findOne({ packageId: pkg.packageId }).lean();
    expect(policy.allowedReceiverIds).toHaveLength(2);
  });

  test('rejects unknown receiver User IDs at package creation', async () => {
    const res = await request(app)
      .post('/api/packages')
      .set('Authorization', `Bearer ${sender.token}`)
      .field('latitude', '19.076')
      .field('longitude', '72.8777')
      .field('radiusMeters', '5000')
      .field('expiryPreset', '24h')
      .field('allowedReceiverIds', JSON.stringify(['CV-DOES-NOT-EXIST']))
      .attach('document', Buffer.from('nope'), 'nope.txt');
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('VALIDATION_ERROR');
  });

  test('authorized receiver B validates, decrypts, and is recorded as allowed', async () => {
    const content = 'Confidential quarterly numbers for authorized receiver only';
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiverB.userId], content });

    const check = await validate(receiverB, pkg.qrPayload);
    expect(check.status).toBe(200);
    expect(check.body.data.status).toBe('ACTIVE');

    const res = await redeem(receiverB, pkg.qrPayload);
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body.data.contentBase64, 'base64').toString()).toBe(content);
    expect(res.body.data.contentBase64).toBeTruthy();

    const granted = await eventsFor(pkg.packageId, 'ACCESS_GRANTED');
    expect(granted.length).toBeGreaterThanOrEqual(1);
    expect(granted.every((e) => e.success === true)).toBe(true);

    const decrypted = await eventsFor(pkg.packageId, 'DOCUMENT_DECRYPTED');
    expect(decrypted.length).toBeGreaterThanOrEqual(1);
    expect(decrypted[0].success).toBe(true);
  });
});

describe('copied QR / unauthorized receiver', () => {
  let sender;
  let receiverB;
  let receiverC;

  beforeAll(async () => {
    sender = await createUser({ name: 'Copy Sender', email: 'copy.sender@example.com', mfa: false });
    receiverB = await createUser({ name: 'Copy Receiver B', email: 'copy.b@example.com' });
    receiverC = await createUser({ name: 'Copy Receiver C', email: 'copy.c@example.com' });
  });

  test('User C copying User B QR is denied with no plaintext and a recorded failure', async () => {
    const pkg = await createPackageAsSender(sender, {
      allowedReceiverIds: [receiverB.userId],
      content: 'Top secret copied-QR can never read',
    });

    const stolenQr = pkg.qrPayload; // User C obtains/copies User B's QR

    const check = await validate(receiverC, stolenQr);
    expect(check.status).toBe(403);
    expect(check.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(JSON.stringify(check.body.data || {})).not.toContain('Top secret');

    const res = await redeem(receiverC, stolenQr);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(res.body.data?.contentBase64).toBeUndefined();
    expect(res.body.data?.originalName).toBeUndefined();

    const failures = await eventsFor(pkg.packageId, 'UNAUTHORIZED_RECEIVER_ATTEMPT');
    expect(failures.length).toBeGreaterThanOrEqual(1);
    expect(failures[0].success).toBe(false);
    expect(failures[0].reason).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    const attacker = await User.findOne({ email: 'copy.c@example.com' }).lean();
    expect(String(failures[0].actorId)).toBe(String(attacker._id));
    expect(failures[0].metadata.attemptingUserId).toBe(receiverC.userId);

    const redeemed = await eventsFor(pkg.packageId, 'PACKAGE_REDEEMED');
    expect(redeemed).toHaveLength(0);

    // Package is untouched and still redeemable by the real authorized receiver
    const legit = await redeem(receiverB, stolenQr);
    expect(legit.status).toBe(200);
    expect(Buffer.from(legit.body.data.contentBase64, 'base64').toString()).toBe(
      'Top secret copied-QR can never read'
    );
  });

  test('unauthorized user cannot start Local AI processing', async () => {
    const pkg = await createPackageAsSender(sender, {
      allowedReceiverIds: [receiverB.userId],
      content: 'AI must never run for an unauthorized user',
    });
    await redeem(receiverB, pkg.qrPayload);

    const attempt = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiverC.token}`)
      .send({
        packageId: pkg.packageId,
        filename: 'secret.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from('AI must never run for an unauthorized user').toString('base64'),
      });
    expect(attempt.status).toBe(403);

    const denied = await eventsFor(pkg.packageId, 'AI_ACCESS_DENIED');
    expect(denied.length).toBeGreaterThanOrEqual(1);
    expect(denied[0].success).toBe(false);
    const started = await eventsFor(pkg.packageId, 'AI_SESSION_STARTED');
    expect(started).toHaveLength(0);
  });
});

describe('same-name users', () => {
  let sender;
  let rahulA;
  let rahulB;

  beforeAll(async () => {
    sender = await createUser({ name: 'Same Name Sender', email: 'same.sender@example.com', mfa: false });
    rahulA = await createUser({ name: 'Rahul Sharma', email: 'rahul.a@example.com' });
    rahulB = await createUser({ name: 'Rahul Sharma', email: 'rahul.b@example.com' });
  });

  test('identical names resolve to distinct unique User IDs', () => {
    expect(rahulA.name).toBe(rahulB.name);
    expect(rahulA.userId).not.toBe(rahulB.userId);
  });

  test('only the authorized same-name user is granted access', async () => {
    const content = 'Same-name disambiguation payload';
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [rahulA.userId], content });

    const allowed = await redeem(rahulA, pkg.qrPayload);
    expect(allowed.status).toBe(200);
    expect(Buffer.from(allowed.body.data.contentBase64, 'base64').toString()).toBe(content);

    const denied = await redeem(rahulB, pkg.qrPayload);
    expect(denied.status).toBe(403);
    expect(denied.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(denied.body.data?.contentBase64).toBeUndefined();

    const failures = await eventsFor(pkg.packageId, 'UNAUTHORIZED_RECEIVER_ATTEMPT');
    expect(failures).toHaveLength(1);
    expect(failures[0].metadata.attemptingUserId).toBe(rahulB.userId);
    expect(failures[0].metadata.attemptingEmail).toBe('rahul.b@example.com');
  });
});

describe('existing security checks with receiver authorization', () => {
  let sender;
  let receiver;

  beforeAll(async () => {
    sender = await createUser({ name: 'Sec Sender', email: 'sec.sender@example.com', mfa: false });
    receiver = await createUser({ name: 'Sec Receiver', email: 'sec.receiver@example.com' });
  });

  test('expired QR is denied and recorded as QR_EXPIRED', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    await AccessPolicy.updateOne({ packageId: pkg.packageId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    const res = await redeem(receiver, pkg.qrPayload);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('QR_EXPIRED');
    const expired = await eventsFor(pkg.packageId, 'QR_EXPIRED');
    expect(expired[0].success).toBe(false);
    expect(expired[0].reason).toBe('QR_EXPIRED');
  });

  test('revoked access is denied and recorded as ACCESS_DENIED / ACCESS_REVOKED', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    const revoke = await request(app)
      .post(`/api/packages/${pkg.packageId}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);
    expect(revoke.status).toBe(200);

    const res = await redeem(receiver, pkg.qrPayload);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('PACKAGE_REVOKED');
    const senderAction = await eventsFor(pkg.packageId, 'PACKAGE_REVOKED');
    expect(senderAction.every((e) => e.success === true)).toBe(true);
    const denied = await eventsFor(pkg.packageId, 'ACCESS_DENIED');
    expect(denied[0].success).toBe(false);
    expect(denied[0].reason).toBe('ACCESS_REVOKED');
  });

  test('one-time use QR cannot be reused and is recorded', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId], oneTimeUse: true });
    const first = await redeem(receiver, pkg.qrPayload);
    expect(first.status).toBe(200);

    const second = await redeem(receiver, pkg.qrPayload);
    expect(second.status).toBe(403);
    expect(second.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
    const reused = await eventsFor(pkg.packageId, 'PACKAGE_ALREADY_REDEEMED');
    expect(reused[0].success).toBe(false);
  });

  test('invalid QR is denied and recorded as QR_INVALID', async () => {
    const res = await redeem(receiver, '{"v":1,"t":"not-a-valid-token"}');
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('QR_INVALID');
    const scan = await TransferEvent.find({ eventType: 'QR_SCAN', success: false }).lean();
    expect(scan.length).toBeGreaterThanOrEqual(1);
    expect(scan[scan.length - 1].reason).toBe('QR_INVALID');
  });

  test('geofence failure is denied and recorded as ACCESS_LOCATION_DENIED', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    const res = await redeem(receiver, pkg.qrPayload, 28.6139, 77.209);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_LOCATION_DENIED');
    const geo = await eventsFor(pkg.packageId, 'ACCESS_LOCATION_DENIED');
    expect(geo[0].success).toBe(false);
    expect(geo[0].reason).toBe('ACCESS_LOCATION_DENIED');
  });

  test('integrity failure blocks decryption and is recorded', async () => {
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [receiver.userId] });
    await DocumentPackage.updateOne({ _id: pkg.packageId }, { $set: { sha256: '00'.repeat(32) } });

    const res = await redeem(receiver, pkg.qrPayload);
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('INTEGRITY_VERIFICATION_FAILED');
    expect(res.body.data?.contentBase64).toBeUndefined();

    const failure = await TransferEvent.findOne({
      packageId: pkg.packageId,
      success: false,
      reason: 'INTEGRITY_VERIFICATION_FAILED',
    }).lean();
    expect(failure).toBeTruthy();
    expect(failure.eventType).toBe('INTEGRITY_VERIFICATION_FAILED');
  });

  test('MFA failure is recorded and does not grant a session', async () => {
    const pending = await request(app)
      .post('/api/auth/login')
      .send({ email: 'sec.receiver@example.com', password: 'CipherVault!Test1' });
    expect(pending.status).toBe(200);
    const pendingToken = pending.body.data.tempToken;

    const bad = await request(app)
      .post('/api/auth/mfa/login-verify')
      .set('Authorization', `Bearer ${pendingToken}`)
      .send({ code: '000000' });
    expect(bad.status).toBe(401);
    expect(bad.body.errorCode).toBe('MFA_FAILED');

    const events = await TransferEvent.find({ eventType: 'MFA_FAILED', success: false }).sort({ timestamp: -1 }).lean();
    expect(events[0].reason).toBe('MFA_FAILED');
  });

  test('MFA is required before redemption', async () => {
    const noMfa = await createUser({ name: 'No MFA Receiver', email: 'nomfa.receiver@example.com', mfa: false });
    const pkg = await createPackageAsSender(sender, { allowedReceiverIds: [noMfa.userId] });
    const res = await redeem(noMfa, pkg.qrPayload);
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('MFA_REQUIRED');
  });
});

describe('access history integrity', () => {
  let sender;
  let receiver;

  beforeAll(async () => {
    sender = await createUser({ name: 'History Sender', email: 'history.sender@example.com', mfa: false });
    receiver = await createUser({ name: 'History Receiver', email: 'history.receiver@example.com' });
  });

  test('history records both successful and failed attempts with identity info', async () => {
    const pkg = await createPackageAsSender(sender, {
      allowedReceiverIds: [receiver.userId],
      content: 'History content must never be logged',
    });

    await redeem(receiver, pkg.qrPayload);

    const outsider = await createUser({ name: 'History Outsider', email: 'history.outsider@example.com' });
    await redeem(outsider, pkg.qrPayload);

    const history = await request(app)
      .get('/api/audit?limit=200')
      .set('Authorization', `Bearer ${sender.token}`);
    expect(history.status).toBe(200);

    const forPackage = history.body.data.events.filter((e) => String(e.packageId) === String(pkg.packageId));
    expect(forPackage.some((e) => e.eventType === 'ACCESS_GRANTED' && e.success === true)).toBe(true);
    expect(forPackage.some((e) => e.eventType === 'DOCUMENT_DECRYPTED' && e.success === true)).toBe(true);

    const denial = forPackage.find((e) => e.eventType === 'UNAUTHORIZED_RECEIVER_ATTEMPT');
    expect(denial.success).toBe(false);
    expect(denial.reason).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(denial.actorEmail).toBe('history.outsider@example.com');
    expect(denial.actorUserId).toBe(outsider.userId);

    // Failed attempts must never be flagged as successful
    expect(forPackage.filter((e) => e.eventType === 'UNAUTHORIZED_RECEIVER_ATTEMPT').every((e) => !e.success)).toBe(true);

    // No plaintext or secrets in the access history payload
    const serialized = JSON.stringify(history.body.data.events);
    expect(serialized).not.toContain('History content must never be logged');
    expect(serialized).not.toContain('contentBase64');
    expect(serialized).not.toContain('wrappedKey');
    expect(serialized).not.toContain(pkg.qrPayload.replace(/"/g, '').slice(0, 40));
  });
});