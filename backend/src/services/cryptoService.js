const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const config = require('../config');
const { sha256Hex, hmacSha256Hex, deriveKey } = require('./cryptoPrimitives');
const { AppError, ERROR_CODES } = require('../utils/errors');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

function getMasterKey() {
  return deriveKey(config.crypto.packageSecret, 'cipher-vault-package-master-v1', 32);
}

function wrapKey(rawKey) {
  const iv = crypto.randomBytes(12);
  const master = getMasterKey();
  const cipher = crypto.createCipheriv('aes-256-gcm', master, iv);
  const encrypted = Buffer.concat([cipher.update(rawKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function unwrapKey(wrappedKeyB64) {
  const buf = Buffer.from(wrappedKeyB64, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const encrypted = buf.subarray(28);
  const master = getMasterKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', master, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

function buildHmacPayload({ sha256, iv, authTag, originalName, mimeType, size }) {
  return [sha256, iv, authTag, originalName, mimeType, String(size)].join('|');
}

async function encryptDocumentBuffer(buffer, meta) {
  const compressed = await gzip(buffer);
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const digest = sha256Hex(ciphertext);
  const hmac = hmacSha256Hex(
    buildHmacPayload({
      sha256: digest,
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      originalName: meta.originalName,
      mimeType: meta.mimeType,
      size: meta.size,
    })
  );

  return {
    ciphertext,
    wrappedKey: wrapKey(key),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    sha256: digest,
    hmac,
    compressed: true,
  };
}

async function decryptDocumentPayload({
  ciphertext,
  wrappedKey,
  iv,
  authTag,
  sha256,
  hmac,
  originalName,
  mimeType,
  size,
}) {
  const computedSha = sha256Hex(ciphertext);
  if (computedSha !== sha256) {
    throw new AppError('Integrity verification failed', {
      statusCode: 400,
      errorCode: ERROR_CODES.INTEGRITY_VERIFICATION_FAILED,
    });
  }

  const expectedHmac = hmacSha256Hex(
    buildHmacPayload({
      sha256,
      iv,
      authTag,
      originalName,
      mimeType,
      size,
    })
  );

  if (expectedHmac !== hmac) {
    throw new AppError('Integrity verification failed', {
      statusCode: 400,
      errorCode: ERROR_CODES.INTEGRITY_VERIFICATION_FAILED,
    });
  }

  try {
    const key = unwrapKey(wrappedKey);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(authTag, 'base64'));
    const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return gunzip(compressed);
  } catch {
    throw new AppError('Document decryption failed', {
      statusCode: 400,
      errorCode: ERROR_CODES.DOCUMENT_DECRYPTION_FAILED,
    });
  }
}

async function writeEncryptedPayload(packageId, ciphertext) {
  await fs.promises.mkdir(config.storage.encryptedPath, { recursive: true });
  const filePath = path.join(config.storage.encryptedPath, `${packageId}.bin`);
  await fs.promises.writeFile(filePath, ciphertext);
  return filePath;
}

async function readEncryptedPayload(location) {
  return fs.promises.readFile(location);
}

module.exports = {
  encryptDocumentBuffer,
  decryptDocumentPayload,
  writeEncryptedPayload,
  readEncryptedPayload,
  buildHmacPayload,
  wrapKey,
  unwrapKey,
};
