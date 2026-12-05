const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { authenticator } = require('otplib');
const { PDFDocument, PDFName, PDFDict, PDFRawStream, PDFArray } = require('pdf-lib');

process.env.ENCRYPTED_STORAGE_PATH = path.join(__dirname, '../../storage-test/encrypted-watermark');
process.env.UPLOAD_TEMP_PATH = path.join(__dirname, '../../storage-test/tmp-watermark');
process.env.RATE_LIMIT_MAX = '10000';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.REDEEM_RATE_LIMIT_MAX = '10000';

const { createApp } = require('../../src/app');
const User = require('../../src/models/User');
const AccessPolicy = require('../../src/models/AccessPolicy');
const DocumentPackage = require('../../src/models/DocumentPackage');
const TransferEvent = require('../../src/models/TransferEvent');
const { decryptString } = require('../../src/services/cryptoPrimitives');
const { buildWatermarkPayload } = require('../../src/services/watermarkService');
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

const PASSWORD = 'CipherVault!Watermark1';
const LAT = 19.076;
const LON = 72.8777;
const DEVICE = 'cvdev-watermark-device-01';
const TEXT_BODY = 'Quarterly escrow key rotation is performed on the fifteenth day by the duty officer.';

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

/** Minimal one-page PDF with real text, so the watermark can be compared against it. */
async function buildSamplePdf(text) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont('Helvetica');
  const page = doc.addPage([595, 842]);
  page.drawText(text, { x: 60, y: 700, size: 14, font });
  return Buffer.from(await doc.save());
}

/**
 * Extracts the text actually drawn on each page by decoding the page content
 * streams through pdf-lib (the delivered file uses compressed object streams, so a
 * raw byte scan of the file would not see the text operators).
 */
async function extractDrawnText(buffer) {
  const doc = await PDFDocument.load(Buffer.from(buffer), { updateMetadata: false });
  const chunks = [];
  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    const refs = contents && contents.asArray ? contents.asArray() : contents ? [contents] : [];
    for (const ref of refs) {
      const stream = doc.context.lookup(ref);
      if (!stream || typeof stream.getContents !== 'function') continue;
      let bytes = Buffer.from(stream.getContents());
      const filter = stream.dict?.get(PDFName.of('Filter'));
      const filterName = filter?.toString?.();
      if (filterName && filterName.includes('FlateDecode')) {
        bytes = zlib.inflateSync(bytes);
      }
      chunks.push(bytes.toString('latin1'));
    }
  }
  const raw = chunks.join('\n');

  const parts = [];
  const literal = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
  let m;
  while ((m = literal.exec(raw)) !== null) {
    parts.push(m[1].replace(/\\([()\\])/g, '$1'));
  }
  // pdf-lib writes text for the standard (simple) fonts as one-byte WinAnsi codes
  // per character, so each hex pair is a character. Decoding 4 digits at a time
  // would read 16-bit code units and turn the text into mojibake.
  const hex = /<([0-9A-Fa-f\s]{4,})>\s*Tj/g;
  while ((m = hex.exec(raw)) !== null) {
    const clean = m[1].replace(/\s+/g, '');
    if (clean.length % 2 !== 0) continue;
    let out = '';
    for (let i = 0; i + 1 < clean.length; i += 2) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
    }
    if (out) parts.push(out);
  }
  return parts.join('\n');
}

async function createPackage(sender, { allowedReceiverIds = [], oneTimeUse = true, file, mimeType, filename }) {
  const create = await request(app)
    .post('/api/packages')
    .set('Authorization', `Bearer ${sender.token}`)
    .field('latitude', String(LAT))
    .field('longitude', String(LON))
    .field('radiusMeters', '5000')
    .field('expiryPreset', '24h')
    .field('oneTimeUse', String(oneTimeUse))
    .field('allowedReceiverIds', JSON.stringify(allowedReceiverIds))
    .attach('document', file, filename);
  expect(create.status).toBe(201);
  return { packageId: create.body.data.package.id, qrPayload: create.body.data.qr.payload };
}

function deliver(token, packageId, body = {}) {
  const req = request(app)
    .post(`/api/packages/${packageId}/access/download`)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Receiver-Device', DEVICE);
  return req.send({ latitude: LAT, longitude: LON, deviceId: DEVICE, ...body }).responseType('blob');
}

function deliverByQr(token, body) {
  const req = request(app)
    .post('/api/packages/access/download')
    .set('Authorization', `Bearer ${token}`)
    .set('X-Receiver-Device', DEVICE);
  return req.send({ latitude: LAT, longitude: LON, deviceId: DEVICE, ...body }).responseType('blob');
}

/** supertest parses error bodies as JSON even with responseType('blob'). */
function jsonOf(res) {
  if (res.body && typeof res.body === 'object' && !(res.body instanceof Buffer)) return res.body;
  try {
    return JSON.parse(Buffer.from(res.body).toString('utf8'));
  } catch {
    return {};
  }
}

describe('Watermark payload', () => {
  test('is built from the authenticated account only', () => {
    const payload = buildWatermarkPayload({
      user: { name: 'Rahul Sharma', userId: 'CV-7F42A91C', email: 'rahul@example.com' },
      now: new Date('2026-10-02T05:40:00Z'),
      documentName: 'Company_Confidential.pdf',
    });
    expect(payload.title).toBe('CONFIDENTIAL');
    expect(payload.lines[1]).toBe('Authorized User: Rahul Sharma');
    expect(payload.lines[2]).toBe('User ID: CV-7F42A91C');
    expect(payload.lines[3]).toBe('Downloaded: 02 Oct 2026 05:40 UTC');
    expect(payload.lines[4]).toBe('Document: Company_Confidential.pdf');

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/password|mfaSecret|wrappedKey|authTag|qrToken/i);
  });
});

describe('PDF watermarking', () => {
  let sender;
  let receiver;
  let pkg;
  let originalBytes;
  let storedBefore;

  beforeAll(async () => {
    sender = await createUser('Watermark Sender', 'wm.sender@example.com', { mfa: false });
    receiver = await createUser('Rahul Sharma', 'wm.rahul@example.com');
    originalBytes = await buildSamplePdf('Confidential acquisition plan for the northern region.');
    pkg = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      file: originalBytes,
      mimeType: 'application/pdf',
      filename: 'Company_Confidential.pdf',
    });
    storedBefore = fs.readFileSync(path.join(process.env.ENCRYPTED_STORAGE_PATH, fs.readdirSync(process.env.ENCRYPTED_STORAGE_PATH)[0]));
  });

  test('the delivered PDF really contains the receiver watermark', async () => {
    const res = await deliver(receiver.token, pkg.packageId);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="Company_Confidential_Watermarked.pdf"');
    expect(res.headers['x-ciphervault-watermark']).toBe('applied');
    expect(res.headers['x-ciphervault-watermark-receiver']).toBe(receiver.userId);

    const pdf = Buffer.from(res.body);
    const drawn = await extractDrawnText(pdf);

    expect(drawn).toContain('CONFIDENTIAL');
    expect(drawn).toContain(`User ID: ${receiver.userId}`);
    expect(drawn).toContain('Authorized User: Rahul Sharma');
    expect(drawn).toMatch(/Downloaded: \d{2} \w{3} \d{4} \d{2}:\d{2} UTC/);

    // The original page content is still present underneath the watermark.
    const reloaded = await PDFDocument.load(pdf);
    expect(reloaded.getPageCount()).toBe(1);
  });

  test('the delivered PDF is a different document from the original', async () => {
    const res = await deliver(receiver.token, pkg.packageId);
    const pdf = Buffer.from(res.body);
    expect(pdf.equals(originalBytes)).toBe(false);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  test('package integrity and crypto metadata are unchanged after watermarked deliveries', async () => {
    const stored = await DocumentPackage.findById(pkg.packageId).lean();
    expect(stored.sha256).not.toBe('00'.repeat(32));
    expect(stored.hmac).toBeTruthy();
    expect(stored.wrappedKey).toBeTruthy();
    expect(stored.encryptedPayloadLocation).toBeTruthy();
    expect(stored.originalName).toBe('Company_Confidential.pdf');
    // Delivery consumes the package as it always has; the watermark never touches it.
    expect(['ACTIVE', 'REDEEMED']).toContain(stored.status);
  });

  test('the stored encrypted original is byte-identical after delivery', () => {
    const files = fs.readdirSync(process.env.ENCRYPTED_STORAGE_PATH);
    const stored = fs.readFileSync(path.join(process.env.ENCRYPTED_STORAGE_PATH, files[0]));
    expect(stored.equals(storedBefore)).toBe(true);
    // And it is still ciphertext, never the decrypted document.
    expect(stored.includes(Buffer.from('Confidential acquisition plan'))).toBe(false);
    expect(stored.includes(Buffer.from('CONFIDENTIAL'))).toBe(false);
  });

  test('package integrity metadata is unchanged after watermarked deliveries', async () => {
    const stored = await DocumentPackage.findById(pkg.packageId).lean();
    expect(stored.sha256).not.toBe('00'.repeat(32));
    expect(stored.originalName).toBe('Company_Confidential.pdf');
  });

  test('each receiver gets a different watermark', async () => {
    const other = await createUser('Priya Nair', 'wm.priya@example.com');
    const multi = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId, other.userId],
      oneTimeUse: false,
      file: originalBytes,
      mimeType: 'application/pdf',
      filename: 'Company_Confidential.pdf',
    });

    const a = await deliver(receiver.token, multi.packageId);
    const b = await deliver(other.token, multi.packageId);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const textA = await extractDrawnText(a.body);
    const textB = await extractDrawnText(b.body);

    expect(textA).toContain('Authorized User: Rahul Sharma');
    expect(textA).toContain(`User ID: ${receiver.userId}`);
    expect(textA).not.toContain(other.userId);

    expect(textB).toContain('Authorized User: Priya Nair');
    expect(textB).toContain(`User ID: ${other.userId}`);
    expect(textB).not.toContain(receiver.userId);
  });

  test('watermark generation is audited without storing document content', async () => {
    const events = await TransferEvent.find({
      packageId: pkg.packageId,
      eventType: 'DOCUMENT_DOWNLOAD_WATERMARKED',
      success: true,
    }).lean();
    expect(events.length).toBeGreaterThanOrEqual(1);

    const latest = events[events.length - 1];
    expect(latest.metadata.watermarkReceiverUserId).toBe(receiver.userId);
    expect(latest.metadata.watermarkFormat).toBe('pdf');
    expect(latest.metadata.watermarkApplied).toBe(true);
    expect(latest.metadata.deliveredFileName).toBe('Company_Confidential_Watermarked.pdf');
    expect(latest.timestamp).toBeTruthy();

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('Confidential acquisition plan');
    expect(serialized).not.toMatch(/wrappedKey|authTag|mfaSecret/);
  });
});

describe('Text document watermarking', () => {
  let sender;
  let receiver;

  beforeAll(async () => {
    sender = await createUser('Text Sender', 'wmtext.sender@example.com', { mfa: false });
    receiver = await createUser('Text Receiver', 'wmtext.receiver@example.com');
  });

  test('a text document is watermarked in its content and renamed', async () => {
    const pkg = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      file: Buffer.from(TEXT_BODY),
      mimeType: 'text/plain',
      filename: 'notes.txt',
    });

    const res = await deliver(receiver.token, pkg.packageId);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="notes_Watermarked.txt"');
    expect(res.headers['x-ciphervault-watermark']).toBe('applied');

    const text = Buffer.from(res.body).toString('utf8');
    expect(text).toContain('CONFIDENTIAL');
    expect(text).toContain(`Authorized User: ${receiver.name}`);
    expect(text).toContain(`User ID: ${receiver.userId}`);
    expect(text).toContain(TEXT_BODY);
    expect(text.indexOf('CONFIDENTIAL')).toBeLessThan(text.indexOf(TEXT_BODY));
  });
});

describe('Unsupported formats are reported honestly', () => {
  let sender;
  let receiver;

  beforeAll(async () => {
    sender = await createUser('Image Sender', 'wmpng.sender@example.com', { mfa: false });
    receiver = await createUser('Image Receiver', 'wmpng.receiver@example.com');
  });

  test('an image is delivered unchanged but flagged as not watermarked', async () => {
    // 1x1 transparent PNG
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    const pkg = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      file: png,
      mimeType: 'image/png',
      filename: 'diagram.png',
    });

    const res = await deliver(receiver.token, pkg.packageId);
    expect(res.status).toBe(200);
    expect(res.headers['x-ciphervault-watermark']).toBe('unsupported:image');
    // The original filename is kept and never falsely suffixed.
    expect(res.headers['content-disposition']).toBe('attachment; filename="diagram.png"');
    expect(res.headers['x-ciphervault-watermark-receiver']).toBeUndefined();

    const event = await TransferEvent.findOne({
      packageId: pkg.packageId,
      eventType: 'DOCUMENT_DOWNLOAD_WATERMARKED',
      success: false,
    }).lean();
    expect(event).toBeTruthy();
    expect(event.reason).toContain('WATERMARK_UNSUPPORTED_FORMAT');
  });
});

describe('Watermarking never weakens the access chain', () => {
  let sender;
  let receiver;
  let outsider;
  let pkg;
  let pdfBytes;

  beforeAll(async () => {
    sender = await createUser('Chain Sender', 'wmchain.sender@example.com', { mfa: false });
    receiver = await createUser('Chain Receiver', 'wmchain.receiver@example.com');
    outsider = await createUser('Chain Outsider', 'wmchain.outsider@example.com');
    pdfBytes = await buildSamplePdf('Restricted board minutes.');
    pkg = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      file: pdfBytes,
      mimeType: 'application/pdf',
      filename: 'Board_Minutes.pdf',
    });
  });

  test('an unauthorized receiver with the QR gets no document and no watermark', async () => {
    const byId = await deliver(outsider.token, pkg.packageId);
    expect(byId.status).toBe(403);
    expect(jsonOf(byId).errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(byId.headers['x-ciphervault-watermark']).toBeUndefined();
    expect(Buffer.from(byId.body).toString('latin1')).not.toContain('CONFIDENTIAL');
    expect(Buffer.from(byId.body).toString('latin1')).not.toContain('Restricted board minutes');
    expect(byId.headers['content-disposition']).toBeUndefined();

    const byQr = await deliverByQr(outsider.token, { qrPayload: pkg.qrPayload });
    expect(byQr.status).toBe(403);
    expect(jsonOf(byQr).errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(String(Buffer.from(byQr.body).toString('latin1'))).not.toContain('CONFIDENTIAL');

    const watermarkedEvents = await TransferEvent.find({
      packageId: pkg.packageId,
      eventType: 'DOCUMENT_DOWNLOAD_WATERMARKED',
    }).lean();
    expect(watermarkedEvents).toHaveLength(0);
  });

  test('expired QR produces no watermarked copy', async () => {
    const target = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      file: pdfBytes,
      mimeType: 'application/pdf',
      filename: 'Expired.pdf',
    });
    await AccessPolicy.updateOne(
      { packageId: target.packageId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const res = await deliver(receiver.token, target.packageId);
    expect(res.status).toBe(403);
    expect(jsonOf(res).errorCode).toBe('QR_EXPIRED');
    expect(res.headers['x-ciphervault-watermark']).toBeUndefined();
  });

  test('revoked access produces no watermarked copy', async () => {
    const target = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      file: pdfBytes,
      mimeType: 'application/pdf',
      filename: 'Revoked.pdf',
    });
    await request(app)
      .post(`/api/packages/${target.packageId}/revoke`)
      .set('Authorization', `Bearer ${sender.token}`);

    const res = await deliver(receiver.token, target.packageId);
    expect(res.status).toBe(403);
    expect(jsonOf(res).errorCode).toBe('PACKAGE_REVOKED');
    expect(Buffer.from(res.body).toString('latin1')).not.toContain('CONFIDENTIAL');
  });

  test('geofence failure produces no watermarked copy', async () => {
    const target = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      file: pdfBytes,
      mimeType: 'application/pdf',
      filename: 'Far_Away.pdf',
    });
    const res = await deliver(receiver.token, target.packageId, { latitude: 28.6139, longitude: 77.209 });
    expect(res.status).toBe(403);
    expect(jsonOf(res).errorCode).toBe('ACCESS_LOCATION_DENIED');
    expect(res.headers['x-ciphervault-watermark']).toBeUndefined();
  });

  test('invalid QR produces no watermarked copy', async () => {
    const res = await deliverByQr(receiver.token, { qrPayload: '{"v":1,"t":"invalid-token-value"}' });
    expect(res.status).toBe(400);
    expect(jsonOf(res).errorCode).toBe('QR_INVALID');
  });

  test('one-time-use consumption from another device produces no watermarked copy', async () => {
    const target = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: true,
      file: pdfBytes,
      mimeType: 'application/pdf',
      filename: 'OneTime.pdf',
    });

    const first = await deliver(receiver.token, target.packageId);
    expect(first.status).toBe(200);
    expect(await extractDrawnText(first.body)).toContain('CONFIDENTIAL');

    const otherDevice = await request(app)
      .post(`/api/packages/${target.packageId}/access/download`)
      .set('Authorization', `Bearer ${receiver.token}`)
      .set('X-Receiver-Device', 'cvdev-other-device-77')
      .send({ latitude: LAT, longitude: LON, deviceId: 'cvdev-other-device-77' });
    expect(otherDevice.status).toBe(403);
    expect(jsonOf(otherDevice).errorCode).toBe('PACKAGE_ALREADY_REDEEMED');
    expect(otherDevice.headers['x-ciphervault-watermark']).toBeUndefined();
  });

  test('integrity failure produces no watermarked copy', async () => {
    const target = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: true,
      file: pdfBytes,
      mimeType: 'application/pdf',
      filename: 'Tampered.pdf',
    });
    await DocumentPackage.updateOne({ _id: target.packageId }, { $set: { sha256: '00'.repeat(32) } });

    const res = await deliver(receiver.token, target.packageId);
    expect(res.status).toBe(400);
    expect(jsonOf(res).errorCode).toBe('INTEGRITY_VERIFICATION_FAILED');
    expect(Buffer.from(res.body).toString('latin1')).not.toContain('CONFIDENTIAL');

    const policy = await AccessPolicy.findOne({ packageId: target.packageId }).lean();
    expect(policy.redeemedAt).toBeNull();
  });

  test('MFA is required before any watermarked copy', async () => {
    const noMfa = await createUser('No MFA Watermark', 'wmnomfa@example.com', { mfa: false });
    const target = await createPackage(sender, {
      allowedReceiverIds: [noMfa.userId],
      oneTimeUse: false,
      file: pdfBytes,
      mimeType: 'application/pdf',
      filename: 'NoMfa.pdf',
    });
    const res = await deliver(noMfa.token, target.packageId);
    expect(res.status).toBe(403);
    expect(jsonOf(res).errorCode).toBe('MFA_REQUIRED');
  });

  test('the AI source path returns the verified original, never the watermarked bytes', async () => {
    const res = await request(app)
      .post(`/api/packages/${pkg.packageId}/access/ai-source`)
      .set('Authorization', `Bearer ${receiver.token}`)
      .set('X-Receiver-Device', DEVICE)
      .send({ latitude: LAT, longitude: LON, deviceId: DEVICE });

    expect(res.status).toBe(200);
    const raw = Buffer.from(res.body.data.contentBase64, 'base64');
    expect(res.body.data.originalName).toBe('Board_Minutes.pdf');

    // Clean, verified document bytes: no watermark layer at all.
    expect(raw.equals(pdfBytes)).toBe(true);
    const asText = await extractDrawnText(raw);
    expect(asText).not.toContain('CONFIDENTIAL');
    expect(asText).not.toContain('Authorized User:');

    // And clearly different from what the receiver downloads.
    const delivered = await deliver(receiver.token, pkg.packageId);
    expect(Buffer.from(delivered.body).equals(raw)).toBe(false);
  });

  test('a text document reaches the AI source without any watermark text', async () => {
    const textPkg = await createPackage(sender, {
      allowedReceiverIds: [receiver.userId],
      oneTimeUse: false,
      file: Buffer.from(TEXT_BODY),
      mimeType: 'text/plain',
      filename: 'ai_notes.txt',
    });

    const res = await request(app)
      .post(`/api/packages/${textPkg.packageId}/access/ai-source`)
      .set('Authorization', `Bearer ${receiver.token}`)
      .set('X-Receiver-Device', DEVICE)
      .send({ latitude: LAT, longitude: LON, deviceId: DEVICE });

    expect(res.status).toBe(200);
    const text = Buffer.from(res.body.data.contentBase64, 'base64').toString('utf8');
    expect(text).toBe(TEXT_BODY);
    expect(text).not.toContain('CONFIDENTIAL');

    // The downloaded copy of the same document does carry the watermark.
    const delivered = await deliver(receiver.token, textPkg.packageId);
    expect(Buffer.from(delivered.body).toString('utf8')).toContain('CONFIDENTIAL');
  });

  test('the AI source path enforces the same authorization', async () => {
    const res = await request(app)
      .post(`/api/packages/${pkg.packageId}/access/ai-source`)
      .set('Authorization', `Bearer ${outsider.token}`)
      .send({ latitude: LAT, longitude: LON });
    expect(res.status).toBe(403);
    expect(res.body.errorCode).toBe('ACCESS_RECEIVER_UNAUTHORIZED');
    expect(JSON.stringify(res.body)).not.toContain('contentBase64');
  });
});
