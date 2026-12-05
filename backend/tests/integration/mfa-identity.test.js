const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-mfa');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-mfa');
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.REDEEM_RATE_LIMIT_MAX = '10000';

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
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

async function registerUser({ name, email }) {
  const res = await request(app).post('/api/auth/register').send({ name, email, password: PASSWORD });
  expect(res.status).toBe(201);
  return res.body.data.user;
}

async function loginUser(email) {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data;
}

/**
 * Recreates an account created before the User ID feature: no userId field at all.
 */
async function createLegacyUser(email) {
  const passwordHash = await User.hashPassword(PASSWORD);
  const result = await User.collection.insertOne({
    name: 'Legacy Account',
    email,
    passwordHash,
    role: 'user',
    mfaEnabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return result.insertedId;
}

function mfaSetup(token) {
  return request(app).post('/api/auth/mfa/setup').set('Authorization', `Bearer ${token}`);
}

function mfaVerify(token, code) {
  return request(app).post('/api/auth/mfa/verify').set('Authorization', `Bearer ${token}`).send({ code });
}

describe('MFA setup — legacy accounts without a User ID', () => {
  // One legacy document only: the unique index on userId allows at most one
  // record with a missing value, which is exactly the real-world situation.
  let legacyId;

  beforeAll(async () => {
    legacyId = await createLegacyUser('legacy.account@example.com');
  });

  test('root cause: a legacy account cannot be saved because userId is required', async () => {
    const before = await User.findById(legacyId).lean();
    expect(before.userId).toBeUndefined();

    // Reproduces the reported failure: saving the document fails schema validation.
    const doc = await User.findById(legacyId);
    doc.mfaSecretEncrypted = 'placeholder';
    await expect(doc.save()).rejects.toMatchObject({ name: 'ValidationError' });

    const untouched = await User.findById(legacyId).select('+mfaSecretEncrypted');
    expect(untouched.mfaSecretEncrypted).toBeNull();
  });

  test('logging in assigns a canonical User ID', async () => {
    const data = await loginUser('legacy.account@example.com');

    const healed = await User.findById(legacyId).lean();
    expect(healed.userId).toMatch(/^CV-[0-9A-F]{8}$/);
    expect(data.user.userId).toBe(healed.userId);
  });

  test('MFA setup succeeds for a legacy account and MFA can be confirmed', async () => {
    const data = await loginUser('legacy.account@example.com');
    const token = data.accessToken;

    const setup = await mfaSetup(token);
    expect(setup.status).toBe(200);
    expect(setup.body.data.secret).toBeTruthy();
    expect(setup.body.data.otpauth).toContain('otpauth://');
    expect(setup.body.data.qrDataUrl).toMatch(/^data:image\/png;base64,/);

    const user = await User.findById(legacyId).select('+mfaSecretEncrypted');
    expect(user.userId).toMatch(/^CV-[0-9A-F]{8}$/);
    expect(user.mfaEnabled).toBe(false);

    const secret = decryptString(user.mfaSecretEncrypted, config.mfa.encryptionSecret);
    const bad = await mfaVerify(token, '000000');
    expect(bad.status).toBe(401);
    expect(bad.body.errorCode).toBe('MFA_FAILED');

    const confirmed = await mfaVerify(token, authenticator.generate(secret));
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.user.mfaEnabled).toBe(true);
    expect(confirmed.body.data.user.userId).toBe(user.userId);
    expect(confirmed.body.data.user.mfaSecretEncrypted).toBeUndefined();
  });

  test('MFA setup ignores a client-supplied invalid userId', async () => {
    const user = await registerUser({ name: 'Invalid Id Sender', email: 'mfa.invalidid@example.com' });
    const data = await loginUser('mfa.invalidid@example.com');

    const setup = await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${data.accessToken}`)
      .send({ userId: 'not-a-valid-id' });
    expect(setup.status).toBe(200);

    const stored = await User.findOne({ email: 'mfa.invalidid@example.com' }).lean();
    expect(stored.userId).toBe(user.userId);
    expect(stored.userId).not.toBe('not-a-valid-id');
  });
});

describe('MFA setup identity rules', () => {
  test('1. normal MFA setup for the authenticated account succeeds', async () => {
    const user = await registerUser({ name: 'Normal Mfa', email: 'mfa.normal@example.com' });
    const data = await loginUser('mfa.normal@example.com');

    const setup = await mfaSetup(data.accessToken);
    expect(setup.status).toBe(200);

    const secret = setup.body.data.secret;
    expect(secret).toMatch(/^[A-Z2-7]{16,}$/i);

    const verified = await mfaVerify(data.accessToken, authenticator.generate(secret));
    expect(verified.status).toBe(200);
    expect(verified.body.data.user.mfaEnabled).toBe(true);
    expect(verified.body.data.user.userId).toBe(user.userId);
  });

  test('2. MFA setup without authentication is rejected', async () => {
    const res = await request(app).post('/api/auth/mfa/setup');
    expect(res.status).toBe(401);
    expect(res.body.errorCode).toBe('AUTH_UNAUTHORIZED');
  });

  test('3. MFA confirmation with an invalid code is rejected and audited', async () => {
    await registerUser({ name: 'Bad Code', email: 'mfa.badcode@example.com' });
    const data = await loginUser('mfa.badcode@example.com');
    await mfaSetup(data.accessToken);

    const res = await mfaVerify(data.accessToken, '111111');
    expect(res.status).toBe(401);
    expect(res.body.errorCode).toBe('MFA_FAILED');

    const failed = await TransferEvent.find({ eventType: 'MFA_FAILED', success: false }).lean();
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect(failed[failed.length - 1].reason).toBe('MFA_FAILED');
    const stored = await User.findOne({ email: 'mfa.badcode@example.com' }).lean();
    expect(stored.mfaEnabled).toBe(false);
  });

  test('4. a user cannot configure MFA for another account', async () => {
    const victim = await registerUser({ name: 'Victim', email: 'mfa.victim@example.com' });
    await registerUser({ name: 'Attacker', email: 'mfa.attacker@example.com' });
    const attackerSession = await loginUser('mfa.attacker@example.com');

    // Any client-supplied identity is ignored: the JWT decides the account.
    const setup = await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${attackerSession.accessToken}`)
      .send({ userId: victim.userId, _id: victim.id, email: victim.email });
    expect(setup.status).toBe(200);

    const victimAfter = await User.findById(victim.id).select('+mfaSecretEncrypted');
    expect(victimAfter.mfaSecretEncrypted).toBeNull();
    expect(victimAfter.mfaEnabled).toBe(false);

    const attackerDoc = await User.findOne({ email: 'mfa.attacker@example.com' }).select('+mfaSecretEncrypted');
    expect(attackerDoc.mfaSecretEncrypted).toBeTruthy();
  });

  test('5. login requires MFA once enabled', async () => {
    await registerUser({ name: 'Mfa Login', email: 'mfa.login@example.com' });
    const first = await loginUser('mfa.login@example.com');
    expect(first.mfaRequired).toBe(false);

    const setup = await mfaSetup(first.accessToken);
    const secret = setup.body.data.secret;
    const confirmed = await mfaVerify(first.accessToken, authenticator.generate(secret));
    expect(confirmed.status).toBe(200);

    const second = await loginUser('mfa.login@example.com');
    expect(second.mfaRequired).toBe(true);
    expect(second.tempToken).toBeTruthy();
    expect(second.accessToken).toBeUndefined();

    const denied = await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${second.tempToken}`);
    expect(denied.status).toBe(401);
    expect(denied.body.errorCode).toBe('MFA_REQUIRED');

    const finished = await request(app)
      .post('/api/auth/mfa/login-verify')
      .set('Authorization', `Bearer ${second.tempToken}`)
      .send({ code: authenticator.generate(secret) });
    expect(finished.status).toBe(200);
    expect(finished.body.data.accessToken).toBeTruthy();
  });

  test('6. non-MFA users keep logging in without MFA', async () => {
    await registerUser({ name: 'No Mfa', email: 'mfa.none@example.com' });
    const data = await loginUser('mfa.none@example.com');
    expect(data.mfaRequired).toBe(false);
    expect(data.accessToken).toBeTruthy();
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${data.accessToken}`);
    expect(me.status).toBe(200);
  });

  test('7. MFA secrets are never written to the audit log', async () => {
    await registerUser({ name: 'Secret Audit', email: 'mfa.secretaudit@example.com' });
    const data = await loginUser('mfa.secretaudit@example.com');
    const setup = await mfaSetup(data.accessToken);
    await mfaVerify(data.accessToken, authenticator.generate(setup.body.data.secret));

    const events = await TransferEvent.find({ eventType: { $in: ['MFA_ENABLED', 'LOGIN_SUCCESS'] } }).lean();
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(setup.body.data.secret);
    expect(serialized).not.toContain('mfaSecretEncrypted');
  });
});

describe('receiver authorization regression after MFA fix', () => {
  test('MFA-enabled receiver is authorized by User ID and copied QR is still blocked', async () => {
    const sender = await registerUser({ name: 'Mfa Sender', email: 'mfa.sender@example.com' });
    const senderSession = await loginUser('mfa.sender@example.com');

    const receiver = await registerUser({ name: 'Mfa Receiver', email: 'mfa.receiver@example.com' });
    const receiverSession = await loginUser('mfa.receiver@example.com');
    const setup = await mfaSetup(receiverSession.accessToken);
    const receiverMfa = await mfaVerify(
      receiverSession.accessToken,
      authenticator.generate(setup.body.data.secret)
    );
    const receiverToken = receiverMfa.body.data.accessToken;

    const outsider = await registerUser({ name: 'Mfa Outsider', email: 'mfa.outsider@example.com' });
    const outsiderSession = await loginUser('mfa.outsider@example.com');
    const outsiderSetup = await mfaSetup(outsiderSession.accessToken);
    const outsiderMfa = await mfaVerify(
      outsiderSession.accessToken,
      authenticator.generate(outsiderSetup.body.data.secret)
    );
    const outsiderToken = outsiderMfa.body.data.accessToken;

    const create = await request(app)
      .post('/api/packages')
      .set('Authorization', `Bearer ${senderSession.accessToken}`)
      .field('latitude', '19.076')
      .field('longitude', '72.8777')
      .field('radiusMeters', '5000')
      .field('expiryPreset', '24h')
      .field('allowedReceiverIds', JSON.stringify([receiver.userId]))
      .attach('document', Buffer.from('MFA protected payload'), 'mfa.txt');
    expect(create.status).toBe(201);
    expect(create.body.data.package.allowedReceiverIds).toEqual([receiver.userId]);

    const denied = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${outsiderToken}`)
      .send({ qrPayload: create.body.data.qr.payload, latitude: 19.076, longitude: 72.8777 });
    expect(denied.status).toBe(403);
    expect(denied.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(denied.body.data?.contentBase64).toBeUndefined();

    const deniedEvent = await TransferEvent.findOne({
      packageId: create.body.data.package.id,
      eventType: 'UNAUTHORIZED_RECEIVER_ATTEMPT',
    }).lean();
    expect(deniedEvent.success).toBe(false);
    expect(deniedEvent.metadata.attemptingUserId).toBe(outsider.userId);
    expect(deniedEvent.metadata.allowedReceiverIds).toEqual([receiver.userId]);

    const allowed = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiverToken}`)
      .send({ qrPayload: create.body.data.qr.payload, latitude: 19.076, longitude: 72.8777 });
    expect(allowed.status).toBe(200);
    expect(Buffer.from(allowed.body.data.contentBase64, 'base64').toString()).toBe('MFA protected payload');
    expect(sender.userId).not.toBe(receiver.userId);
  });
});
