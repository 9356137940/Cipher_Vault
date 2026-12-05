const rateLimit = require('express-rate-limit');
const config = require('../config');
const { ERROR_CODES } = require('../utils/errors');

function createLimiter({ max, windowMs, message = 'Too many requests', skip, skipSuccessfulRequests }) {
  return rateLimit({
    windowMs: windowMs || config.rateLimit.windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip,
    skipSuccessfulRequests,
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        message,
        data: null,
        errorCode: ERROR_CODES.RATE_LIMITED,
        requestId: req.requestId || null,
      });
    },
  });
}

/**
 * Endpoints that carry their own, stricter bucket below. They are skipped by the
 * general limiter so ordinary API traffic can never consume the budget that
 * governs credential guessing.
 */
const DEDICATED_AUTH_PATHS = ['/api/auth/login', '/api/auth/register', '/api/auth/mfa/'];

function hasDedicatedBucket(req) {
  const path = (req.originalUrl || req.url || '').split('?')[0];
  return DEDICATED_AUTH_PATHS.some((p) => path === p || path.startsWith(p));
}

const generalLimiter = createLimiter({ max: config.rateLimit.max, skip: hasDedicatedBucket });
// Sign-in and account creation are metered separately on purpose: they used to
// share one IP-keyed bucket, so registering the sender/receiver/outsider accounts
// a demo needs burned the same budget that protects password guessing.
// These deliberately have NO skip: they are the protection for exactly the paths
// the general limiter steps aside for.
//
// skipSuccessfulRequests is the important part. This bucket exists to cap how
// many passwords (or 6-digit codes) can be GUESSED, so only failures should spend
// it. Charging successful sign-ins meant a legitimate user who signed in ~20 times
// inside the window was locked out with RATE_LIMITED even with the right password,
// and because the key is the IP, that lockout applied to every other local account.
// Wrong passwords still return 401 and are still counted, so brute-force protection
// is unchanged - only the self-inflicted lockout is gone.
const authLimiter = createLimiter({
  max: config.rateLimit.authMax,
  windowMs: config.rateLimit.authWindowMs,
  message: 'Too many authentication attempts',
  skipSuccessfulRequests: true,
});
const registerLimiter = createLimiter({
  max: config.rateLimit.registerMax,
  message: 'Too many registration attempts',
});
// MFA codes are 6 digits, so these endpoints are the most attractive to brute
// force and were previously unlimited. Same rule as login: only rejected codes
// count towards the guessing budget.
const mfaLimiter = createLimiter({
  max: config.rateLimit.mfaMax,
  message: 'Too many MFA attempts',
  skipSuccessfulRequests: true,
});
const redeemLimiter = createLimiter({ max: config.rateLimit.redeemMax, message: 'Too many redemption attempts' });

module.exports = { generalLimiter, authLimiter, registerLimiter, mfaLimiter, redeemLimiter };
