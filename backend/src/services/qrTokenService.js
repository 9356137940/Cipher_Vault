const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { sha256Hex, timingSafeEqualHex } = require('./cryptoPrimitives');

function createQrToken(packageId) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const token = jwt.sign(
    {
      pkg: packageId,
      nonce,
      typ: 'cv_qr_v1',
    },
    config.crypto.qrTokenSecret,
    { expiresIn: '365d' }
  );
  return { token, tokenHash: sha256Hex(token) };
}

function verifyQrToken(token) {
  try {
    const payload = jwt.verify(token, config.crypto.qrTokenSecret);
    if (payload.typ !== 'cv_qr_v1' || !payload.pkg) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function matchesTokenHash(token, storedHash) {
  return timingSafeEqualHex(sha256Hex(token), storedHash);
}

module.exports = { createQrToken, verifyQrToken, matchesTokenHash };
