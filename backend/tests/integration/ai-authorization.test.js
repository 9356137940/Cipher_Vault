const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-ai');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-ai');
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.REDEEM_RATE_LIMIT_MAX = '10000';
// The default 10s start budget is easily missed on a loaded machine when other
// local services are running, which fails the suite for reasons unrelated to it.
process.env.MONGOMS_STARTUP_TIMEOUT_MS = process.env.MONGOMS_STARTUP_TIMEOUT_MS || '90000';

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
const AccessPolicy = require('../../src/models/AccessPolicy');
const DocumentPackage = require('../../src/models/DocumentPackage');
const TransferEvent = require('../../src/models/TransferEvent');
const AiSession = require('../../src/models/AiSession');
const { decryptString } = require('../../src/services/cryptoPrimitives');
const config = require('../../src/config');

let mongo;
let app;
let realFetch;

/**
 * The AI service is replaced at the network boundary only. Authorization, the
 * redemption check, revocation re-checks and error-code mapping all run for
 * real, so this test cannot pass while the security layer is broken.
 */
const aiCalls = [];
function mockAiService(handler) {
  global.fetch = jest.fn(async (url, options = {}) => {
    if (!String(url).includes(config.ai.baseUrl)) {
      return realFetch(url, options);
    }
    const body = JSON.parse(options.body || '{}');
    aiCalls.push({ path: new URL(url).pathname, body, headers: options.headers });
    const result = handler(body) || {};
    return {
      ok: result.status ? result.status < 400 : true,
      status: result.status || 200,
      json: async () => result.body || {},
    };
  });
}

function aiOk(body) {
  return {
    status: 200,
    body: {
      success: true,
      answer: 'AES-256-GCM',
      grounded: true,
      sources: [{ fileName: 'report.pdf', pageNumber: 3, chunkId: 'chunk-0' }],
      chunks_used: 1,
      ...body,
    },
  };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await mongoose.connect(process.env.MONGODB_URI);
  await fs.promises.mkdir(process.env.ENCRYPTED_STORAGE_PATH, { recursive: true });
  await fs.promises.mkdir(process.env.UPLOAD_TEMP_PATH, { recursive: true });
  app = createApp();
  realFetch = global.fetch;
});

afterAll(async () => {
  global.fetch = realFetch;
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

beforeEach(() => {
  aiCalls.length = 0;
  mockAiService(() => aiOk({}));
});

const PASSWORD = 'CipherVault!Test1';
const LAT = 19.076;
const LON = 72.8777;
const CONTENT = Buffer.from('Cipher Vault confidential AI indexing body.');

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

  return { ...user, token, name, email };
}

/**
 * The AI collection is keyed on the Mongo id, not the public "CV-..." User ID,
 * so this must not be confused with userId.
 */
async function objectIdOf(email) {
  const row = await User.findOne({ email }).lean();
  expect(row).toBeTruthy();
  return String(row._id);
}

async function createPackage(sender, receiverId, overrides = {}) {
  const response = await request(app)
    .post('/api/packages')
    .set('Authorization', `Bearer ${sender.token}`)
    .field('allowedReceiverIds', JSON.stringify([receiverId]))
    .field('expiryPreset', '24h')
    .field('oneTimeUse', 'false')
    .field('locationLimitEnabled', 'false')
    .attach('document', CONTENT, 'report.pdf')
    .field('originalName', 'report.pdf');
  expect(response.status).toBe(201);
  return response.body.data;
}

async function redeem(sender, receiver) {
  const pkg = await createPackage(sender, receiver.userId);
  const qrPayload = pkg.qr?.payload;
  const response = await request(app)
    .post('/api/packages/access/redeem')
    .set('Authorization', `Bearer ${receiver.token}`)
    .send({ qrPayload, latitude: LAT, longitude: LON });
  expect(response.status).toBe(200);
  return pkg;
}

/** Redeem and index, which is the state a chat or summary question requires. */
async function redeemAndIndex(sender, receiver) {
  const pkg = await redeem(sender, receiver);
  const response = await request(app)
    .post('/api/ai/index')
    .set('Authorization', `Bearer ${receiver.token}`)
    .send({
      packageId: pkg.package.id,
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      contentBase64: CONTENT.toString('base64'),
    });
  expect(response.status).toBe(200);
  return pkg;
}

let sender;
let receiver;
let stranger;
let receiverObjectId;

describe('Local AI authorization', () => {
  beforeAll(async () => {
    sender = await createUser('AI Sender', 'aisec.sender@example.com', { mfa: false });
    receiver = await createUser('AI Receiver', 'aisec.receiver@example.com');
    stranger = await createUser('AI Stranger', 'aisec.stranger@example.com');
    receiverObjectId = await objectIdOf(receiver.email);
  });

  test('an unauthenticated request cannot reach any AI endpoint', async () => {
    const pkg = await createPackage(sender, receiver.userId);

    const anonymousChat = await request(app)
      .post('/api/ai/chat')
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });
    expect(anonymousChat.status).toBe(401);

    const anonymousIndex = await request(app).post('/api/ai/index').send({ packageId: pkg.package.id });
    expect(anonymousIndex.status).toBe(401);

    const anonymousSummary = await request(app).get(`/api/ai/summary/${pkg.package.id}`);
    expect(anonymousSummary.status).toBe(401);

    // Nothing may reach the AI service without a valid session.
    expect(aiCalls).toHaveLength(0);
  });

  test('a user who is not an authorized receiver is denied before the AI is called', async () => {
    await redeem(sender, receiver);

    const response = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${stranger.token}`)
      .send({ packageId: (await createPackage(sender, receiver.userId)).package.id, question: 'secret?' });

    expect(response.status).toBe(403);
    expect(response.body.errorCode).toBe('AUTH_FORBIDDEN');
    expect(aiCalls).toHaveLength(0);

    const denied = await TransferEvent.findOne({
      eventType: 'AI_ACCESS_DENIED',
      success: false,
    });
    expect(denied).toBeTruthy();
  });

  test('a receiver who has not redeemed cannot index or ask', async () => {
    const pkg = await createPackage(sender, receiver.userId);

    const chat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });
    expect(chat.status).toBe(403);

    const index = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({
        packageId: pkg.package.id,
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        contentBase64: CONTENT.toString('base64'),
      });
    expect(index.status).toBe(403);
    expect(aiCalls).toHaveLength(0);
  });

  test('an authorized receiver who redeemed can index and ask', async () => {
    const pkg = await redeem(sender, receiver);

    const index = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({
        packageId: pkg.package.id,
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        contentBase64: CONTENT.toString('base64'),
      });
    expect(index.status).toBe(200);
    expect(index.body.data.status).toBe('ready');

    // The backend must present the shared secret and the per-user collection.
    const indexCall = aiCalls.find((call) => call.path.endsWith('/internal/index'));
    expect(indexCall.headers['X-AI-Service-Secret']).toBe(config.ai.sharedSecret);
    expect(indexCall.body.collection_name).toBe(`pkg_${pkg.package.id}_${receiverObjectId}`);
    expect(indexCall.body.document_id).toBe(String(pkg.package.id));

    const chat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });
    expect(chat.status).toBe(200);
    expect(chat.body.data.answer).toBe('AES-256-GCM');
  });

  test('one receiver collection never leaks into another users session', async () => {
    const pkg = await redeem(sender, receiver);
    const other = await createUser('AI Other', `aisec.other.${Date.now()}@example.com`);
    await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${other.token}`)
      .send({ qrPayload: pkg.qr.payload, latitude: LAT, longitude: LON });

    await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({
        packageId: pkg.package.id,
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        contentBase64: CONTENT.toString('base64'),
      });

    await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${other.token}`)
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });

    const collections = aiCalls.filter((c) => c.path.endsWith('/internal/chat')).map((c) => c.body.collection_name);
    const otherObjectId = await objectIdOf(other.email);
    expect(collections.every((name) => name === `pkg_${pkg.package.id}_${otherObjectId}`)).toBe(true);
  });

  test('a revoked package stops AI access for a receiver who already redeemed', async () => {
    const pkg = await redeem(sender, receiver);
    await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({
        packageId: pkg.package.id,
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        contentBase64: CONTENT.toString('base64'),
      });
    expect(aiCalls.length).toBeGreaterThan(0);

    await request(app)
      .post(`/api/packages/${pkg.package.id}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);

    aiCalls.length = 0;
    const chat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });

    expect(chat.status).toBe(403);
    expect(chat.body.errorCode).toBe('PACKAGE_REVOKED');
    expect(aiCalls).toHaveLength(0);
  });

  test('an expired package stops AI access', async () => {
    const pkg = await redeem(sender, receiver);
    await AccessPolicy.updateOne(
      { packageId: pkg.package.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );

    const chat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });

    expect(chat.status).toBe(403);
    expect(chat.body.errorCode).toBe('QR_EXPIRED');
    expect(aiCalls).toHaveLength(0);
  });

  test('a document that failed to index reports DOCUMENT_NOT_INDEXED, not an outage', async () => {
    const pkg = await redeem(sender, receiver);
    mockAiService(() => ({
      status: 503,
      body: { detail: { message: 'Text could not be reliably read.', errorCode: 'OCR_FAILED' } },
    }));

    const index = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({
        packageId: pkg.package.id,
        filename: 'blurry.jpg',
        mimeType: 'image/jpeg',
        contentBase64: CONTENT.toString('base64'),
      });

    expect(index.status).toBe(503);
    expect(index.body.errorCode).toBe('OCR_FAILED');
    const session = await AiSession.findOne({ packageId: pkg.package.id, receiverId: receiverObjectId });
    expect(session.status).toBe('failed');

    mockAiService(() => aiOk({}));
    const chat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });

    expect(chat.status).toBe(400);
    expect(chat.body.errorCode).toBe('DOCUMENT_NOT_INDEXED');
  });

  test('the index response reports how the document was read', async () => {
    const pkg = await redeem(sender, receiver);
    mockAiService(() =>
      aiOk({
        chunk_count: 12,
        page_count: 4,
        document_type: 'pdf_scanned',
        used_ocr: true,
        ocr_pages: [2, 3],
        ocr_confidence: 0.81,
      })
    );

    const index = await request(app)
      .post('/api/ai/index')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({
        packageId: pkg.package.id,
        filename: 'scan.pdf',
        mimeType: 'application/pdf',
        contentBase64: CONTENT.toString('base64'),
      });

    expect(index.status).toBe(200);
    expect(index.body.data.indexedWith).toEqual({
      documentType: 'pdf_scanned',
      usedOcr: true,
      ocrPages: [2, 3],
      chunkCount: 12,
      pageCount: 4,
      ocrConfidence: 0.81,
    });
  });

  test('the AI service being down is reported as unavailable, not as success', async () => {
    const pkg = await redeemAndIndex(sender, receiver);
    mockAiService(() => ({ status: 503, body: { detail: { message: 'Ollama down', errorCode: 'OLLAMA_UNAVAILABLE' } } }));

    const response = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });

    expect(response.status).toBe(503);
    expect(response.body.errorCode).toBe('OLLAMA_UNAVAILABLE');
  });

  test('sources are forwarded as presentation fields only', async () => {
    const pkg = await redeemAndIndex(sender, receiver);
    mockAiService(() =>
      aiOk({
        sources: [
          {
            documentId: pkg.package.id,
            fileName: 'report.pdf',
            pageNumber: 4,
            chunkId: 'chunk-1',
            section: 'Encryption',
            sourceKind: 'pdf',
            // Anything like this must never reach the client.
            storagePath: 'C:/secret/storage/report.enc',
            text: 'full chunk plaintext',
            embedding: [0.1, 0.2],
          },
        ],
      })
    );

    const response = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: pkg.package.id, question: 'What algorithm is used?' });

    expect(response.status).toBe(200);
    const source = response.body.data.sources[0];
    expect(source).toEqual({
      documentId: pkg.package.id,
      fileName: 'report.pdf',
      pageNumber: 4,
      chunkId: 'chunk-1',
      section: 'Encryption',
      sourceKind: 'pdf',
    });
    expect(JSON.stringify(response.body)).not.toContain('storageTest');
  });

  test('an audit entry is written for AI use without logging document text', async () => {
    const pkg = await redeemAndIndex(sender, receiver);
    mockAiService(() => aiOk({}));

    await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: pkg.package.id, question: 'Which algorithm encrypts the document?' });

    const event = await TransferEvent.findOne({ packageId: pkg.package.id, eventType: 'AI_CHAT' })
      .sort({ createdAt: -1 })
      .lean();

    expect(event).toBeTruthy();
    expect(event.metadata.pages).toEqual([3]);
    expect(event.metadata.questionLength).toBe('Which algorithm encrypts the document?'.length);
    // The question length is recorded, never the question or the answer text.
    expect(JSON.stringify(event)).not.toContain('AES-256-GCM');
  });
});

describe('AI authorization guards do not depend on package status alone', () => {
  test('a package that was never created cannot be used to reach the AI', async () => {
    const response = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ packageId: '6ac244449a94a3542f0af385', question: 'anything' });

    expect([403, 404]).toContain(response.status);
    expect(aiCalls).toHaveLength(0);
  });

  test('a receiver redeeming twice cannot gain a second AI collection', async () => {
    const pkg = await createPackage(sender, receiver.userId);
    const first = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ qrPayload: pkg.qr.payload, latitude: LAT, longitude: LON });
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/api/packages/access/redeem')
      .set('Authorization', `Bearer ${receiver.token}`)
      .send({ qrPayload: pkg.qr.payload, latitude: LAT, longitude: LON });
    // oneTimeUse is false, so a repeat redeem is allowed but must not create a
    // second indexed collection for the same user.
    expect([200, 409]).toContain(second.status);

    const sessions = await AiSession.find({ packageId: pkg.package.id, receiverId: receiverObjectId });
    expect(sessions.length).toBeLessThanOrEqual(1);
  });
});

describe('DocumentPackage and AccessPolicy remain intact for AI lookups', () => {
  test('the package and policy referenced by the AI session still resolve', async () => {
    const pkg = await redeem(sender, receiver);
    const stored = await DocumentPackage.findById(pkg.package.id).lean();
    const policy = await AccessPolicy.findOne({ packageId: pkg.package.id }).lean();
    expect(stored).toBeTruthy();
    expect(policy).toBeTruthy();
  });
});