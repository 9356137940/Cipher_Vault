const { haversineDistanceMeters, isWithinGeofence } = require('../../src/services/geofenceService');
const { encryptDocumentBuffer, decryptDocumentPayload } = require('../../src/services/cryptoService');
const { isExpired } = require('../../src/services/accessPolicyService');
const { ERROR_CODES } = require('../../src/utils/errors');

describe('geofenceService', () => {
  test('distance near zero for same point', () => {
    expect(haversineDistanceMeters(19.076, 72.8777, 19.076, 72.8777)).toBeLessThan(1);
  });

  test('allows inside radius and denies outside', () => {
    const center = { centerLat: 19.076, centerLon: 72.8777, radiusMeters: 500 };
    const inside = isWithinGeofence({ latitude: 19.0761, longitude: 72.8778, ...center });
    const outside = isWithinGeofence({ latitude: 19.1, longitude: 72.9, ...center });
    expect(inside.allowed).toBe(true);
    expect(outside.allowed).toBe(false);
  });
});

describe('cryptoService', () => {
  test('encrypts and decrypts round-trip', async () => {
    const buf = Buffer.from('Confidential Cipher Vault document');
    const meta = { originalName: 'secret.txt', mimeType: 'text/plain', size: buf.length };
    const enc = await encryptDocumentBuffer(buf, meta);
    const plain = await decryptDocumentPayload({
      ciphertext: enc.ciphertext,
      wrappedKey: enc.wrappedKey,
      iv: enc.iv,
      authTag: enc.authTag,
      sha256: enc.sha256,
      hmac: enc.hmac,
      ...meta,
    });
    expect(plain.toString('utf8')).toBe(buf.toString('utf8'));
  });

  test('rejects tampered ciphertext', async () => {
    const buf = Buffer.from('Confidential');
    const meta = { originalName: 'secret.txt', mimeType: 'text/plain', size: buf.length };
    const enc = await encryptDocumentBuffer(buf, meta);
    enc.ciphertext[0] ^= 0xff;
    await expect(
      decryptDocumentPayload({
        ciphertext: enc.ciphertext,
        wrappedKey: enc.wrappedKey,
        iv: enc.iv,
        authTag: enc.authTag,
        sha256: enc.sha256,
        hmac: enc.hmac,
        ...meta,
      })
    ).rejects.toMatchObject({ errorCode: ERROR_CODES.INTEGRITY_VERIFICATION_FAILED });
  });

  test('rejects wrong hmac', async () => {
    const buf = Buffer.from('Confidential');
    const meta = { originalName: 'secret.txt', mimeType: 'text/plain', size: buf.length };
    const enc = await encryptDocumentBuffer(buf, meta);
    await expect(
      decryptDocumentPayload({
        ciphertext: enc.ciphertext,
        wrappedKey: enc.wrappedKey,
        iv: enc.iv,
        authTag: enc.authTag,
        sha256: enc.sha256,
        hmac: '00'.repeat(32),
        ...meta,
      })
    ).rejects.toMatchObject({ errorCode: ERROR_CODES.INTEGRITY_VERIFICATION_FAILED });
  });
});

describe('accessPolicyService expiry', () => {
  test('detects before/at/after expiry', () => {
    const expiresAt = new Date('2026-10-01T18:30:00Z');
    expect(isExpired(expiresAt, new Date('2026-10-01T18:29:59Z'))).toBe(false);
    expect(isExpired(expiresAt, new Date('2026-10-01T18:30:00Z'))).toBe(true);
    expect(isExpired(expiresAt, new Date('2026-10-01T18:30:01Z'))).toBe(true);
  });
});
