const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { authenticator } = require('otplib');
const QRCode = require('qrcode');
const config = require('../config');
const User = require('../models/User');
const { encryptString, decryptString } = require('./cryptoPrimitives');
const { AppError, ERROR_CODES } = require('../utils/errors');
const { recordAudit } = require('./auditService');
const logger = require('../utils/logger');

authenticator.options = { window: 1 };

function signAccessToken(user) {
  return jwt.sign(
    { sub: user.id, role: user.role, purpose: 'access' },
    config.jwt.secret,
    { expiresIn: config.jwt.expiresIn }
  );
}

function signMfaPendingToken(user) {
  return jwt.sign(
    { sub: user.id, role: user.role, purpose: 'mfa_pending' },
    config.jwt.secret,
    { expiresIn: config.jwt.mfaTempExpiresIn }
  );
}

/**
 * Unique, non-sequential, display-name-independent account ID used for
 * receiver authorization (AccessPolicy.allowedReceiverIds).
 * Format: CV-XXXXXXXX (8 uppercase hex chars from a CSPRNG).
 */
function generateUserIdCandidate() {
  return `CV-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

async function generateUniqueUserId(customId = null) {
  if (customId) {
    const existing = await User.findOne({ userId: customId });
    if (!existing) return customId;
  }
  // 32^8 space makes a collision negligible; the DB unique index is the real guard.
  for (let i = 0; i < 10; i++) {
    const candidate = generateUserIdCandidate();
    const existing = await User.findOne({ userId: candidate });
    if (!existing) return candidate;
  }
  return `CV-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

/**
 * Accounts created before the User ID feature have no userId. Assigning one is
 * required before any save (MFA setup/verify) and before they can appear in an
 * AccessPolicy.allowedReceiverIds list. Never derived from the display name.
 */
async function ensureUserId(user) {
  if (user.userId) return user.userId;
  user.userId = await generateUniqueUserId();
  await user.save();
  return user.userId;
}

/**
 * One-time backfill so every existing account carries a stable unique User ID.
 */
async function backfillMissingUserIds() {
  const legacyUsers = await User.find({
    $or: [{ userId: { $exists: false } }, { userId: null }, { userId: '' }],
  }).select('_id');

  let healed = 0;
  for (const legacy of legacyUsers) {
    try {
      const userId = await generateUniqueUserId();
      const result = await User.updateOne(
        { _id: legacy._id, $or: [{ userId: { $exists: false } }, { userId: null }, { userId: '' }] },
        { $set: { userId } }
      );
      if (result.modifiedCount > 0) healed += 1;
    } catch (err) {
      logger.error('Failed to assign User ID to legacy account', {
        userMongoId: String(legacy._id),
        message: err.message,
      });
    }
  }
  if (healed > 0) {
    logger.info('Assigned unique User IDs to existing accounts', { healed });
  }
  return healed;
}

async function register({ name, email, password, userId, ipAddress }) {
  const existing = await User.findOne({ email: email.toLowerCase() });
  if (existing) {
    throw new AppError('Email is already registered. Sign in instead or use another email address.', {
      statusCode: 409,
      errorCode: ERROR_CODES.VALIDATION_ERROR,
    });
  }

  const assignedUserId = await generateUniqueUserId(userId);
  const passwordHash = await User.hashPassword(password);
  const user = await User.create({
    userId: assignedUserId,
    name,
    email: email.toLowerCase(),
    passwordHash,
    role: 'user',
  });

  await recordAudit({
    actorId: user._id,
    eventType: 'USER_REGISTERED',
    success: true,
    ipAddress,
  });

  return user;
}

async function login({ email, password, ipAddress }) {
  const user = await User.findOne({ email: email.toLowerCase() }).select('+passwordHash +mfaSecretEncrypted');
  if (!user || !(await user.verifyPassword(password))) {
    await recordAudit({
      eventType: 'LOGIN_FAILED',
      success: false,
      reason: ERROR_CODES.AUTH_INVALID_CREDENTIALS,
      ipAddress,
      metadata: { email: email.toLowerCase() },
    });
    throw new AppError('Invalid email or password', {
      statusCode: 401,
      errorCode: ERROR_CODES.AUTH_INVALID_CREDENTIALS,
    });
  }

  // Accounts created before the User ID feature get one on first successful login.
  await ensureUserId(user);

  if (user.mfaEnabled) {
    await recordAudit({
      actorId: user._id,
      eventType: 'LOGIN_MFA_REQUIRED',
      success: true,
      ipAddress,
    });
    return {
      mfaRequired: true,
      tempToken: signMfaPendingToken(user),
      user: user.toSafeJSON(),
    };
  }

  await recordAudit({
    actorId: user._id,
    eventType: 'LOGIN_SUCCESS',
    success: true,
    ipAddress,
  });

  return {
    mfaRequired: false,
    accessToken: signAccessToken(user),
    user: user.toSafeJSON(),
  };
}

async function setupMfa(user) {
  if (user.mfaEnabled) {
    throw new AppError('MFA is already enabled', {
      statusCode: 400,
      errorCode: ERROR_CODES.MFA_ALREADY_ENABLED,
    });
  }

  const secret = authenticator.generateSecret();
  user.mfaSecretEncrypted = encryptString(secret, config.mfa.encryptionSecret);
  await user.save();

  const otpauth = authenticator.keyuri(user.email, config.mfa.issuer, secret);
  const qrDataUrl = await QRCode.toDataURL(otpauth);

  return { secret, otpauth, qrDataUrl };
}

async function verifyMfaSetup(user, code) {
  if (!user.mfaSecretEncrypted) {
    throw new AppError('MFA setup not started', {
      statusCode: 400,
      errorCode: ERROR_CODES.MFA_FAILED,
    });
  }

  const secret = decryptString(user.mfaSecretEncrypted, config.mfa.encryptionSecret);
  const valid = authenticator.check(String(code), secret);
  if (!valid) {
    await recordAudit({
      actorId: user._id,
      eventType: 'MFA_FAILED',
      success: false,
      reason: ERROR_CODES.MFA_FAILED,
    });
    throw new AppError('Invalid MFA code', {
      statusCode: 401,
      errorCode: ERROR_CODES.MFA_FAILED,
    });
  }

  user.mfaEnabled = true;
  await user.save();
  await recordAudit({
    actorId: user._id,
    eventType: 'MFA_ENABLED',
    success: true,
  });

  return { accessToken: signAccessToken(user), user: user.toSafeJSON() };
}

async function verifyMfaLogin(user, code, ipAddress) {
  if (!user.mfaEnabled || !user.mfaSecretEncrypted) {
    throw new AppError('MFA is not enabled', {
      statusCode: 400,
      errorCode: ERROR_CODES.MFA_FAILED,
    });
  }

  const secret = decryptString(user.mfaSecretEncrypted, config.mfa.encryptionSecret);
  const valid = authenticator.check(String(code), secret);
  if (!valid) {
    await recordAudit({
      actorId: user._id,
      eventType: 'MFA_FAILED',
      success: false,
      reason: ERROR_CODES.MFA_FAILED,
      ipAddress,
    });
    throw new AppError('Invalid MFA code', {
      statusCode: 401,
      errorCode: ERROR_CODES.MFA_FAILED,
    });
  }

  await recordAudit({
    actorId: user._id,
    eventType: 'LOGIN_SUCCESS',
    success: true,
    ipAddress,
    metadata: { via: 'mfa' },
  });

  return { accessToken: signAccessToken(user), user: user.toSafeJSON() };
}

module.exports = {
  register,
  login,
  setupMfa,
  verifyMfaSetup,
  verifyMfaLogin,
  signAccessToken,
  generateUniqueUserId,
  ensureUserId,
  backfillMissingUserIds,
};
