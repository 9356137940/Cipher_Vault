const express = require('express');
const aiClient = require('../services/aiClient');
const { authenticate } = require('../middleware/auth');
const { chatRules } = require('../validators');
const { success } = require('../utils/response');
const { AppError, ERROR_CODES } = require('../utils/errors');
const TransferEvent = require('../models/TransferEvent');
const AccessPolicy = require('../models/AccessPolicy');
const DocumentPackage = require('../models/DocumentPackage');
const { recordAudit } = require('../services/auditService');

const router = express.Router();

/**
 * Emergency revoke and expiry must also stop Local AI. A receiver who redeemed
 * before the sender revoked the package must not keep querying the local model,
 * so the current policy state is re-checked on every AI request.
 */
async function assertPackageNotRevoked(packageId, userId, ipAddress) {
  const policy = await AccessPolicy.findOne({ packageId }).lean();
  const pkg = await DocumentPackage.findById(packageId).select('status').lean();
  const revoked =
    policy?.revokedAt ||
    policy?.status === 'REVOKED' ||
    pkg?.status === 'REVOKED' ||
    false;
  const expired = Boolean(policy?.expiresAt && new Date(policy.expiresAt).getTime() <= Date.now());

  if (revoked) {
    await recordAudit({
      packageId,
      actorId: userId || null,
      eventType: 'ACCESS_DENIED',
      success: false,
      reason: ERROR_CODES.ACCESS_REVOKED,
      ipAddress,
      metadata: { surface: 'local_ai', revokedAt: policy?.revokedAt || null },
    });
    throw new AppError('Document access has been revoked', {
      statusCode: 403,
      errorCode: ERROR_CODES.PACKAGE_REVOKED,
    });
  }

  if (expired) {
    await recordAudit({
      packageId,
      actorId: userId || null,
      eventType: 'ACCESS_DENIED',
      success: false,
      reason: ERROR_CODES.QR_EXPIRED,
      ipAddress,
      metadata: { surface: 'local_ai', expiresAt: policy?.expiresAt || null },
    });
    throw new AppError('Document access has expired', {
      statusCode: 403,
      errorCode: ERROR_CODES.QR_EXPIRED,
    });
  }
}

/**
 * Local AI is only reachable by a user who completed redemption, which itself
 * requires being in the package's allowedReceiverIds. Denied attempts are audited.
 */
async function assertReceiverRedeemed(packageId, userId, ipAddress) {
  const event = await TransferEvent.findOne({
    packageId,
    actorId: userId,
    eventType: 'PACKAGE_REDEEMED',
    success: true,
  });
  if (!event) {
    await recordAudit({
      packageId,
      actorId: userId,
      eventType: 'AI_ACCESS_DENIED',
      success: false,
      reason: ERROR_CODES.ACCESS_DENIED,
      ipAddress,
    });
    throw new AppError('Document must be redeemed before AI access', {
      statusCode: 403,
      errorCode: ERROR_CODES.AUTH_FORBIDDEN,
    });
  }

  await assertPackageNotRevoked(packageId, userId, ipAddress);
}

router.post('/index', authenticate, async (req, res, next) => {
  try {
    const { packageId, filename, mimeType, contentBase64 } = req.body;
    if (!packageId || !contentBase64 || !filename || !mimeType) {
      throw new AppError('packageId, filename, mimeType, and contentBase64 are required', {
        statusCode: 400,
        errorCode: ERROR_CODES.VALIDATION_ERROR,
      });
    }
    await assertReceiverRedeemed(packageId, req.user._id, req.ip);
    const session = await aiClient.indexDocument({
      packageId,
      receiverId: req.user._id,
      filename,
      mimeType,
      contentBase64,
    });
    await recordAudit({
      packageId,
      actorId: req.user._id,
      eventType: 'AI_SESSION_STARTED',
      success: true,
      ipAddress: req.ip,
      metadata: { sessionId: session.id, receiverUserId: req.user.userId },
    });
    return success(res, {
      message: 'Document indexed for local AI',
      data: {
        sessionId: session.id,
        status: session.status,
        // How the local AI service actually read this document, so the workspace
        // can state it rather than implying a text layer was always available.
        indexedWith: session.indexedWith || null,
      },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/chat', authenticate, chatRules, async (req, res, next) => {
  try {
    await assertReceiverRedeemed(req.body.packageId, req.user._id, req.ip);
    const result = await aiClient.chat({
      packageId: req.body.packageId,
      receiverId: req.user._id,
      question: req.body.question,
    });
    return success(res, { message: 'OK', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

router.get('/summary/:packageId', authenticate, async (req, res, next) => {
  try {
    await assertReceiverRedeemed(req.params.packageId, req.user._id, req.ip);
    const result = await aiClient.summarize({
      packageId: req.params.packageId,
      receiverId: req.user._id,
    });
    return success(res, { message: 'OK', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
