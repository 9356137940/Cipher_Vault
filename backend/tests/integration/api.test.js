const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp');

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
const authService = require('../../src/services/authService');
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

async function registerAndLogin(email, enableMfa = true) {
  await request(app).post('/api/auth/register').send({
    name: 'Test User',
    email,
    password: 'CipherVault!Test1',
  });
  const login = await request(app).post('/api/auth/login').send({
    email,
    password: 'CipherVault!Test1',
  });
  let token = login.body.data.accessToken;
  if (enableMfa) {
    const setup = await request(app)
      .post('/api/auth/mfa/setup')
      .set('Authorization', `Bearer ${token}`);
    const user = await User.findOne({ email }).select('+mfaSecretEncrypted');
    const secret = decryptString(user.mfaSecretEncrypted, config.mfa.encryptionSecret);
    const code = authenticator.generate(secret);
    const verify = await request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ code });
    token = verify.body.data.accessToken;
  }
  return token;
}

describe('auth API', () => {
  test('registers and logs in', async () => {
    const reg = await request(app).post('/api/auth/register').send({
      name: 'Alice',
      email: 'alice@example.com',
      password: 'CipherVault!Alice1',
    });
    expect(reg.status).toBe(201);
    const login = await request(app).post('/api/auth/login').send({
      email: 'alice@example.com',
      password: 'CipherVault!Alice1',
    });
    expect(login.status).toBe(200);
    expect(login.body.data.accessToken).toBeTruthy();
  });

  test('rejects bad credentials', async () => {
    const login = await request(app).post('/api/auth/login').send({
      email: 'alice@example.com',
      password: 'wrong-password',
    });
    expect(login.status).toBe(401);
    expect(login.body.errorCode).toBe('AUTH_INVALID_CREDENTIALS');
  });
});

describe('package expiry and redemption', () => {
  test('creates package and rejects expired redemption', async () => {
    const senderToken = await registerAndLogin('sender1@example.com', false);
    const receiverToken = await registerAndLogin('receiver1@example.com', true);

    const create = await request(app)
      .post('/api/packages')
      .set('Authorization', `Bearer ${senderToken}`)
      .field('latitude', '19.076')
      .field('longitude', '72.8777')
      .field('radiusMeters', '5000')
      .field('expiryPreset', '15m')
      .field('oneTimeUse', 'true')
      .attach('document', Buffer.from('Hello Cipher Vault'), 'hello.txt');

    expect(create.status).toBe(201);
    const qrPayload = create.body.data.qr.payload;
    const packageId = create.body.data.package.id;

    // Force expiry
    const AccessPolicy = require('../../src/models/AccessPolicy');
    await AccessPolicy.updateOne({ packageId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    const redeem = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiverToken}`)
      .send({
        qrPayload,
        latitude: 19.076,
        longitude: 72.8777,
      });

    expect(redeem.status).toBe(403);
    expect(redeem.body.errorCode).toBe('QR_EXPIRED');
  });

  test('valid redemption then rejects second use', async () => {
    const senderToken = await registerAndLogin('sender2@example.com', false);
    const receiverToken = await registerAndLogin('receiver2@example.com', true);

    const create = await request(app)
      .post('/api/packages')
      .set('Authorization', `Bearer ${senderToken}`)
      .field('latitude', '19.076')
      .field('longitude', '72.8777')
      .field('radiusMeters', '5000')
      .field('expiryPreset', '24h')
      .field('oneTimeUse', 'true')
      .attach('document', Buffer.from('One time secret'), 'once.txt');

    expect(create.status).toBe(201);
    const qrPayload = create.body.data.qr.payload;

    const first = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiverToken}`)
      .send({ qrPayload, latitude: 19.076, longitude: 72.8777 });
    expect(first.status).toBe(200);
    expect(Buffer.from(first.body.data.contentBase64, 'base64').toString()).toBe('One time secret');

    const second = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiverToken}`)
      .send({ qrPayload, latitude: 19.076, longitude: 72.8777 });
    expect(second.status).toBe(403);
    expect(second.body.errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
  });

  test('denies outside geofence', async () => {
    const senderToken = await registerAndLogin('sender3@example.com', false);
    const receiverToken = await registerAndLogin('receiver3@example.com', true);

    const create = await request(app)
      .post('/api/packages')
      .set('Authorization', `Bearer ${senderToken}`)
      .field('latitude', '19.076')
      .field('longitude', '72.8777')
      .field('radiusMeters', '100')
      .field('expiryPreset', '24h')
      .attach('document', Buffer.from('Geo secret'), 'geo.txt');

    const qrPayload = create.body.data.qr.payload;
    const redeem = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiverToken}`)
      .send({ qrPayload, latitude: 28.6139, longitude: 77.209 });
    expect(redeem.status).toBe(403);
    expect(redeem.body.errorCode).toBe('ACCESS_LOCATION_DENIED');
  });
});
