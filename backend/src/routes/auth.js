const express = require('express');
const authService = require('../services/authService');
const { authenticate, authenticateMfaPending } = require('../middleware/auth');
const { authLimiter, registerLimiter, mfaLimiter } = require('../middleware/rateLimit');
const { registerRules, loginRules, mfaCodeRules } = require('../validators');
const { success } = require('../utils/response');

const router = express.Router();

router.post('/register', registerLimiter, registerRules, async (req, res, next) => {
  try {
    const user = await authService.register({
      name: req.body.name,
      email: req.body.email,
      password: req.body.password,
      ipAddress: req.ip,
    });
    return success(res, {
      statusCode: 201,
      message: 'Registration successful',
      data: { user: user.toSafeJSON() },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/login', authLimiter, loginRules, async (req, res, next) => {
  try {
    const result = await authService.login({
      email: req.body.email,
      password: req.body.password,
      ipAddress: req.ip,
    });
    return success(res, {
      message: result.mfaRequired ? 'MFA required' : 'Login successful',
      data: result,
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/mfa/setup', authenticate, mfaLimiter, async (req, res, next) => {
  try {
    const result = await authService.setupMfa(req.user);
    return success(res, {
      message: 'MFA setup started',
      data: result,
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/mfa/verify', authenticate, mfaLimiter, mfaCodeRules, async (req, res, next) => {
  try {
    const result = await authService.verifyMfaSetup(req.user, req.body.code);
    return success(res, {
      message: 'MFA enabled',
      data: result,
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/mfa/login-verify', authenticateMfaPending, mfaLimiter, mfaCodeRules, async (req, res, next) => {
  try {
    const result = await authService.verifyMfaLogin(req.user, req.body.code, req.ip);
    return success(res, {
      message: 'Login successful',
      data: result,
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/me', authenticate, async (req, res) => {
  return success(res, {
    message: 'OK',
    data: { user: req.user.toSafeJSON() },
    requestId: req.requestId,
  });
});

router.get('/users', authenticate, async (req, res, next) => {
  try {
    const User = require('../models/User');
    const { search } = req.query;
    let query = {};
    if (search && search.trim()) {
      const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      query = {
        $or: [{ name: regex }, { email: regex }, { userId: regex }],
      };
    }
    const users = await User.find(query).select('userId name email').limit(50).lean();
    return success(res, {
      message: 'Users fetched',
      data: {
        users: users.map((u) => ({
          id: String(u._id),
          userId: u.userId,
          name: u.name,
          email: u.email,
        })),
      },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
