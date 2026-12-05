const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-registration');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-registration');
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.REDEEM_RATE_LIMIT_MAX = '10000';

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
const AccessPolicy = require('../../src/models/AccessPolicy');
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

function registerApi(body) {
  return request(app).post('/api/auth/register').send(body);
}

describe('registration validation', () => {
  test('1. valid registration succeeds and returns a generated User ID', async () => {
    const res = await registerApi({
      name: 'Rahul Sharma',
      email: 'reg.valid@example.com',
      password: 'CipherVault!Test1',
      confirmPassword: 'CipherVault!Test1',
    });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.email).toBe('reg.valid@example.com');
    expect(res.body.data.user.userId).toMatch(/^CV-[0-9A-F]{8}$/);
    expect(res.body.data.user.role).toBe('user');
    expect(res.body.data.user.passwordHash).toBeUndefined();
    expect(res.body.data.user.mfaSecretEncrypted).toBeUndefined();
  });

  test('2. duplicate email returns a clear conflict error', async () => {
    const payload = {
      name: 'Rahul Sharma',
      email: 'reg.duplicate@example.com',
      password: 'CipherVault!Test1',
      confirmPassword: 'CipherVault!Test1',
    };
    expect((await registerApi(payload)).status).toBe(201);

    const dup = await registerApi(payload);
    expect(dup.status).toBe(409);
    expect(dup.body.errorCode).toBe('VALIDATION_ERROR');
    expect(dup.body.message).toMatch(/already registered/i);
    expect(JSON.stringify(dup.body)).not.toContain('CipherVault!Test1');
  });

  test('3. invalid email returns a clear validation error naming the field', async () => {
    const res = await registerApi({
      name: 'Bad Email',
      email: 'not-an-email',
      password: 'CipherVault!Test1',
      confirmPassword: 'CipherVault!Test1',
    });
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('VALIDATION_ERROR');
    expect(res.body.message).toBe('Validation failed: Enter a valid email address');
    expect(JSON.stringify(res.body)).not.toContain('Invalid value');
  });

  test('4. empty required fields return clear per-field messages', async () => {
    const res = await registerApi({ name: '', email: '', password: '' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Name must be between 2 and 120 characters');
    expect(res.body.message).toContain('Enter a valid email address');
    expect(res.body.message).toContain('Password must be between 10 and 128 characters');
    expect(res.body.message).not.toContain('Invalid value');
    const paths = res.body.details.map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['name', 'email', 'password']));
  });

  test('5. weak password returns a clear validation error', async () => {
    const short = await registerApi({ name: 'Weak Pass', email: 'weak1@example.com', password: 'Ab1!xyz' });
    expect(short.status).toBe(400);
    expect(short.body.message).toBe('Validation failed: Password must be between 10 and 128 characters');

    const noDigit = await registerApi({
      name: 'Weak Pass',
      email: 'weak2@example.com',
      password: 'CipherVaultTest',
    });
    expect(noDigit.body.message).toBe('Validation failed: Password must include a number');
    expect(noDigit.body.message).not.toContain('Invalid value');
  });

  test('6. password mismatch returns a clear validation error', async () => {
    const res = await registerApi({
      name: 'Mismatch User',
      email: 'mismatch@example.com',
      password: 'CipherVault!Test1',
      confirmPassword: 'CipherVault!Different1',
    });
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('VALIDATION_ERROR');
    expect(res.body.message).toBe('Validation failed: Passwords do not match');
    expect(JSON.stringify(res.body)).not.toContain('CipherVault!Different1');
  });

  test('7. names with normal spaces succeed', async () => {
    const res = await registerApi({
      name: '  Rahul Kumar Sharma  ',
      email: 'reg.spaces@example.com',
      password: 'CipherVault!Test1',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.user.name).toBe('Rahul Kumar Sharma');
  });

  test('8. generated User IDs are unique, stable and name-independent', async () => {
    const ids = new Set();
    for (let i = 0; i < 12; i++) {
      const res = await registerApi({
        name: 'Rahul Sharma',
        email: `bulk${i}@example.com`,
        password: 'CipherVault!Test1',
      });
      expect(res.status).toBe(201);
      ids.add(res.body.data.user.userId);
    }
    expect(ids.size).toBe(12);

    const stored = await User.findOne({ email: 'bulk0@example.com' }).lean();
    expect(stored.userId).toMatch(/^CV-[0-9A-F]{8}$/);
    expect(stored.name).toBe('Rahul Sharma');

    // Stability: the ID does not change on subsequent logins
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'bulk0@example.com', password: 'CipherVault!Test1' });
    expect(login.status).toBe(200);
    expect(login.body.data.user.userId).toBe(stored.userId);
  });

  test('9. newly registered account can log in', async () => {
    await registerApi({
      name: 'Login User',
      email: 'reg.login@example.com',
      password: 'CipherVault!Test1',
    });
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'reg.login@example.com', password: 'CipherVault!Test1' });
    expect(login.status).toBe(200);
    expect(login.body.data.accessToken).toBeTruthy();
    expect(login.body.data.user.email).toBe('reg.login@example.com');
    expect(login.body.data.user.userId).toMatch(/^CV-[0-9A-F]{8}$/);
  });

  test('10. MFA setup and verification still work after registration', async () => {
    const reg = await registerApi({
      name: 'MFA User',
      email: 'reg.mfa@example.com',
      password: 'CipherVault!Test1',
      confirmPassword: 'CipherVault!Test1',
    });
    expect(reg.status).toBe(201);

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'reg.mfa@example.com', password: 'CipherVault!Test1' });
    expect(login.status).toBe(200);
    expect(login.body.data.mfaRequired).toBe(false);
    const accessToken = login.body.data.accessToken;

    const setup = await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(setup.status).toBe(200);

    const user = await User.findOne({ email: 'reg.mfa@example.com' }).select('+mfaSecretEncrypted');
    const secret = decryptString(user.mfaSecretEncrypted, config.mfa.encryptionSecret);

    const verified = await request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ code: authenticator.generate(secret) });
    expect(verified.status).toBe(200);
    expect(verified.body.data.accessToken).toBeTruthy();
    expect(verified.body.data.user.mfaEnabled).toBe(true);
    expect(verified.body.data.user.userId).toBe(reg.body.data.user.userId);

    // Subsequent logins now require MFA
    const mfaLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'reg.mfa@example.com', password: 'CipherVault!Test1' });
    expect(mfaLogin.body.data.mfaRequired).toBe(true);
    const tempToken = mfaLogin.body.data.tempToken;

    const badCode = await request(app)
      .post('/api/auth/mfa/login-verify')
      .set('Authorization', `Bearer ${tempToken}`)
      .send({ code: '000000' });
    expect(badCode.status).toBe(401);
    expect(badCode.body.errorCode).toBe('MFA_FAILED');

    const mfaVerified = await request(app)
      .post('/api/auth/mfa/login-verify')
      .set('Authorization', `Bearer ${tempToken}`)
      .send({ code: authenticator.generate(secret) });
    expect(mfaVerified.status).toBe(200);
    expect(mfaVerified.body.data.accessToken).toBeTruthy();
  });

  test('11. validation errors never echo submitted values', async () => {
    const res = await registerApi({
      name: 'Leak Probe',
      email: 'leak@example.com',
      password: 'SuperSecret123!',
      confirmPassword: 'SuperSecretDifferent123!',
    });
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('SuperSecret123!');
    expect(serialized).not.toContain('SuperSecretDifferent123!');
    expect(res.body.details.every((d) => d.value === undefined)).toBe(true);
  });

  test('12. generated User ID works as an authorized receiver', async () => {
    const senderReg = await registerApi({
      name: 'Sender Flow',
      email: 'reg.sender@example.com',
      password: 'CipherVault!Test1',
    });
    const senderLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'reg.sender@example.com', password: 'CipherVault!Test1' });

    const receiverReg = await registerApi({
      name: 'Receiver Flow',
      email: 'reg.receiver@example.com',
      password: 'CipherVault!Test1',
    });
    const receiverLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'reg.receiver@example.com', password: 'CipherVault!Test1' });

    // Receiver must complete MFA before redemption
    await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${receiverLogin.body.data.accessToken}`);
    const receiverRow = await User.findOne({ email: 'reg.receiver@example.com' }).select('+mfaSecretEncrypted');
    const receiverSecret = decryptString(receiverRow.mfaSecretEncrypted, config.mfa.encryptionSecret);
    const receiverMfa = await request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${receiverLogin.body.data.accessToken}`)
      .send({ code: authenticator.generate(receiverSecret) });
    const receiverToken = receiverMfa.body.data.accessToken;

    const create = await request(app)
      .post('/api/packages')
      .set('Authorization', `Bearer ${senderLogin.body.data.accessToken}`)
      .field('latitude', '19.076')
      .field('longitude', '72.8777')
      .field('radiusMeters', '5000')
      .field('expiryPreset', '24h')
      .field('oneTimeUse', 'true')
      .field('allowedReceiverIds', JSON.stringify([receiverReg.body.data.user.userId]))
      .attach('document', Buffer.from('Registration flow payload'), 'flow.txt');

    expect(create.status).toBe(201);
    expect(create.body.data.package.allowedReceiverIds).toEqual([receiverReg.body.data.user.userId]);

    const policy = await AccessPolicy.findOne({ packageId: create.body.data.package.id }).lean();
    expect(policy.allowedReceiverIds).toEqual([receiverReg.body.data.user.userId]);

    const redeem = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiverToken}`)
      .send({
        qrPayload: create.body.data.qr.payload,
        latitude: 19.076,
        longitude: 72.8777,
      });
    expect(redeem.status).toBe(200);
    expect(Buffer.from(redeem.body.data.contentBase64, 'base64').toString()).toBe(
      'Registration flow payload'
    );
    expect(senderReg.body.data.user.userId).not.toBe(receiverReg.body.data.user.userId);
  });

  test('userId is not accepted from the client to impersonate another account', async () => {
    const first = await registerApi({
      name: 'First Account',
      email: 'first@example.com',
      password: 'CipherVault!Test1',
    });
    const second = await registerApi({
      name: 'Second Account',
      email: 'second@example.com',
      password: 'CipherVault!Test1',
      userId: first.body.data.user.userId,
    });
    expect(second.status).toBe(201);
    expect(second.body.data.user.userId).not.toBe(first.body.data.user.userId);
  });
});