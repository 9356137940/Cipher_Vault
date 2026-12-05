const crypto = require('crypto');
const config = require('../config');

function deriveKey(secret, salt, length = 32) {
  return crypto.scryptSync(secret, salt, length);
}

function encryptString(plaintext, secret) {
  const iv = crypto.randomBytes(12);
  const key = deriveKey(secret, 'cipher-vault-string-v1');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function decryptString(payload, secret) {
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const encrypted = buf.subarray(28);
  const key = deriveKey(secret, 'cipher-vault-string-v1');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256Hex(data, secret = config.crypto.hmacSecret) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

function timingSafeEqualHex(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

module.exports = {
  deriveKey,
  encryptString,
  decryptString,
  sha256Hex,
  hmacSha256Hex,
  timingSafeEqualHex,
};
