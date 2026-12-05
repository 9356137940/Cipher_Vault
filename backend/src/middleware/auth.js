const jwt = require('jsonwebtoken');
const config = require('../config');
const User = require('../models/User');
const { ensureUserId } = require('../services/authService');
const { AppError, ERROR_CODES } = require('../utils/errors');

function extractToken(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice(7);
}

async function authenticate(req, _res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        errorCode: ERROR_CODES.AUTH_UNAUTHORIZED,
      });
    }

    let payload;
    try {
      payload = jwt.verify(token, config.jwt.secret);
    } catch {
      throw new AppError('Invalid or expired token', {
        statusCode: 401,
        errorCode: ERROR_CODES.AUTH_UNAUTHORIZED,
      });
    }

    if (payload.purpose === 'mfa_pending') {
      throw new AppError('MFA verification required', {
        statusCode: 401,
        errorCode: ERROR_CODES.MFA_REQUIRED,
      });
    }

    const user = await User.findById(payload.sub).select('+mfaSecretEncrypted');
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        errorCode: ERROR_CODES.AUTH_UNAUTHORIZED,
      });
    }

    // Legacy accounts without a User ID get one assigned before any later save
    // (MFA setup/verify) would fail schema validation.
    await ensureUserId(user);

    req.user = user;
    req.auth = { userId: user.id, role: user.role };
    next();
  } catch (err) {
    next(err);
  }
}

async function authenticateMfaPending(req, _res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        errorCode: ERROR_CODES.AUTH_UNAUTHORIZED,
      });
    }

    let payload;
    try {
      payload = jwt.verify(token, config.jwt.secret);
    } catch {
      throw new AppError('Invalid or expired token', {
        statusCode: 401,
        errorCode: ERROR_CODES.AUTH_UNAUTHORIZED,
      });
    }

    if (payload.purpose !== 'mfa_pending') {
      throw new AppError('MFA pending token required', {
        statusCode: 401,
        errorCode: ERROR_CODES.AUTH_UNAUTHORIZED,
      });
    }

    const user = await User.findById(payload.sub).select('+mfaSecretEncrypted');
    if (!user) {
      throw new AppError('Authentication required', {
        statusCode: 401,
        errorCode: ERROR_CODES.AUTH_UNAUTHORIZED,
      });
    }

    await ensureUserId(user);

    req.user = user;
    req.auth = { userId: user.id, role: user.role, purpose: 'mfa_pending' };
    next();
  } catch (err) {
    next(err);
  }
}

function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return next(
        new AppError('Insufficient permissions', {
          statusCode: 403,
          errorCode: ERROR_CODES.AUTH_FORBIDDEN,
        })
      );
    }
    next();
  };
}

module.exports = { authenticate, authenticateMfaPending, requireRole };
