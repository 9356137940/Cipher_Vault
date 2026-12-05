const express = require('express');
const packageService = require('../services/packageService');
const accessLocationService = require('../services/accessLocationService');
const { authenticate } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const { redeemLimiter } = require('../middleware/rateLimit');
const { accessLocationRules, deliveryLocationRules } = require('../validators');
const { success } = require('../utils/response');
const { AppError, ERROR_CODES } = require('../utils/errors');
const { createQrToken } = require('../services/qrTokenService');
const DocumentPackage = require('../models/DocumentPackage');

const router = express.Router();

/**
 * Multipart bodies deliver repeated fields as arrays and single fields as strings.
 * Accept either a JSON array string or repeated allowedReceiverIds fields.
 */
function parseAllowedReceiverIds(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of list) {
    if (item === undefined || item === null) continue;
    const value = String(item).trim();
    if (!value) continue;
    if (value.startsWith('[')) {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) out.push(...parsed);
      continue;
    }
    out.push(value);
  }
  return out.map((v) => String(v).trim()).filter(Boolean);
}

/**
 * Multipart booleans arrive as strings. Only an explicit "false" turns the
 * Location Limit off, so a missing or malformed field keeps the secure default.
 */
function parseLocationLimitEnabled(raw) {
  if (raw === undefined || raw === null || raw === '') return true;
  const value = String(raw).trim().toLowerCase();
  return !(value === 'false' || value === '0' || value === 'off' || value === 'no');
}

router.post('/', authenticate, upload.single('document'), async (req, res, next) => {
  try {
    const result = await packageService.createPackage({
      sender: req.user,
      file: req.file,
      latitude: req.body.latitude,
      longitude: req.body.longitude,
      radiusMeters: req.body.radiusMeters,
      locationLimitEnabled: parseLocationLimitEnabled(req.body.locationLimitEnabled),
      expiryPreset: req.body.expiryPreset,
      customExpiresAt: req.body.customExpiresAt,
      oneTimeUse: req.body.oneTimeUse !== 'false' && req.body.oneTimeUse !== false,
      allowedReceiverIds: parseAllowedReceiverIds(req.body.allowedReceiverIds),
      ipAddress: req.ip,
    });

    const qr = await packageService.generateQrImage(result.qrToken);

    return success(res, {
      statusCode: 201,
      message: 'Secure package created',
      data: {
        package: {
          id: result.pkg.id,
          originalName: result.pkg.originalName,
          mimeType: result.pkg.mimeType,
          size: result.pkg.size,
          status: result.pkg.status,
          expiresAt: result.policy.expiresAt,
          oneTimeUse: result.policy.oneTimeUse,
          allowedReceiverIds: result.policy.allowedReceiverIds,
          locationLimitEnabled: result.policy.locationLimitEnabled !== false,
          latitude: result.policy.latitude,
          longitude: result.policy.longitude,
          radiusMeters: result.policy.radiusMeters,
        },
        qr: {
          dataUrl: qr.dataUrl,
          payload: qr.payload,
        },
      },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/', authenticate, async (req, res, next) => {
  try {
    const packages = await packageService.listSenderPackages(req.user._id);
    return success(res, { message: 'OK', data: { packages }, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

/**
 * Documents the signed-in user is an authorized receiver for. Resolved strictly by
 * the caller's canonical User ID; no QR token is involved and none is stored.
 */
router.get('/received', authenticate, async (req, res, next) => {
  try {
    const documents = await packageService.listReceivedPackages(req.user);
    return success(res, { message: 'OK', data: { documents }, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/status', authenticate, async (req, res, next) => {
  try {
    const { pkg, policy, status } = await packageService.getPackageForSender(req.params.id, req.user._id);
    return success(res, {
      message: 'OK',
      data: {
        id: pkg.id,
        status,
        originalName: pkg.originalName,
        expiresAt: policy?.expiresAt,
        redeemedAt: policy?.redeemedAt,
        revokedAt: policy?.revokedAt,
        oneTimeUse: policy?.oneTimeUse,
        allowedReceiverIds: policy?.allowedReceiverIds ?? [],
        locationLimitEnabled: policy ? policy.locationLimitEnabled !== false : true,
        latitude: policy?.latitude,
        longitude: policy?.longitude,
        radiusMeters: policy?.radiusMeters,
      },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Secure Access Location Map — read side.
 *
 * Visualization only. This endpoint never grants access, never re-evaluates the
 * geofence and never returns a QR token, key or plaintext. Authorization is
 * enforced here in the service: only the package sender and receivers who are
 * either on the policy allow-list or have a real authorized access event on this
 * package can read it. Everyone else gets 403 ACCESS_LOCATION_FORBIDDEN.
 */
router.get('/:id/access-location', authenticate, async (req, res, next) => {
  try {
    if (!req.user.mfaEnabled) {
      throw new AppError('MFA must be enabled before viewing access locations', {
        statusCode: 403,
        errorCode: ERROR_CODES.MFA_REQUIRED,
      });
    }
    const data = await accessLocationService.getAccessLocationView({
      packageId: req.params.id,
      user: req.user,
      ipAddress: req.ip,
    });
    return success(res, { message: 'OK', data, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

/**
 * Full authorized access-event history for one package.
 *
 * The sender sees every authorized access; an authorized receiver sees only their
 * own. `receiverUserId` filters to one event so the sender can switch between
 * multiple receivers on the same map. The filter is applied server-side after
 * authorization, so a receiver cannot enumerate other receivers by guessing
 * User IDs. This is a read of audit records only — it never makes an
 * authorization decision and never exposes a record the access chain did not
 * already grant.
 */
router.get('/:id/access-location/history', authenticate, async (req, res, next) => {
  try {
    if (!req.user.mfaEnabled) {
      throw new AppError('MFA must be enabled before viewing access locations', {
        statusCode: 403,
        errorCode: ERROR_CODES.MFA_REQUIRED,
      });
    }
    const data = await accessLocationService.getAccessLocationHistory({
      packageId: req.params.id,
      user: req.user,
      receiverUserId: req.query.receiverUserId || null,
      ipAddress: req.ip,
    });
    return success(res, { message: 'OK', data, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/qr', authenticate, async (req, res, next) => {
  try {
    const { pkg } = await packageService.getPackageForSender(req.params.id, req.user._id);
    // Re-issue display QR from a fresh signed token that still matches stored hash is impossible
    // without storing the raw token. Instead regenerate token and rotate hash for ACTIVE packages only.
    if (pkg.status !== 'ACTIVE') {
      throw new AppError('QR can only be regenerated for ACTIVE packages', {
        statusCode: 400,
        errorCode: ERROR_CODES.PACKAGE_INVALID_STATUS,
      });
    }
    const { token, tokenHash } = createQrToken(pkg.id);
    pkg.qrTokenHash = tokenHash;
    await pkg.save();
    const qr = await packageService.generateQrImage(token);
    return success(res, {
      message: 'QR generated',
      data: { qr: { dataUrl: qr.dataUrl, payload: qr.payload }, packageId: pkg.id },
      requestId: req.requestId,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/revoke', authenticate, async (req, res, next) => {
  try {
    const result = await packageService.revokeSenderPackage(req.params.id, req.user._id, req.ip);
    return success(res, { message: 'Package revoked', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

router.post('/access/validate', authenticate, redeemLimiter, accessLocationRules, async (req, res, next) => {
  try {
    const result = await packageService.validateAccess({
      qrRaw: req.body.qrPayload,
      user: req.user,
      latitude: Number(req.body.latitude),
      longitude: Number(req.body.longitude),
      ipAddress: req.ip,
    });
    return success(res, { message: 'Access validation passed', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

router.post('/access/redeem', authenticate, redeemLimiter, accessLocationRules, async (req, res, next) => {
  try {
    if (!req.user.mfaEnabled) {
      throw new AppError('MFA must be enabled before redeeming packages', {
        statusCode: 403,
        errorCode: ERROR_CODES.MFA_REQUIRED,
      });
    }
    const result = await packageService.redeemPackage({
      qrRaw: req.body.qrPayload,
      user: req.user,
      latitude: Number(req.body.latitude),
      longitude: Number(req.body.longitude),
      ipAddress: req.ip,
      deviceId: resolveDeviceId(req),
    });
    return success(res, { message: 'Package redeemed', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

// Spec paths also include /api/packages/:id/access/validate and redeem
router.post('/:id/access/validate', authenticate, redeemLimiter, async (req, res, next) => {
  try {
    const pkg = await DocumentPackage.findById(req.params.id);
    if (!pkg) {
      throw new AppError('Package not found', { statusCode: 404, errorCode: ERROR_CODES.NOT_FOUND });
    }
    if (!req.body.qrPayload) {
      throw new AppError('qrPayload is required', { statusCode: 400, errorCode: ERROR_CODES.VALIDATION_ERROR });
    }
    const result = await packageService.validateAccess({
      qrRaw: req.body.qrPayload,
      user: req.user,
      latitude: Number(req.body.latitude),
      longitude: Number(req.body.longitude),
      ipAddress: req.ip,
    });
    if (String(result.packageId) !== String(req.params.id)) {
      throw new AppError('QR does not match package', { statusCode: 400, errorCode: ERROR_CODES.QR_INVALID });
    }
    return success(res, { message: 'Access validation passed', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/access/redeem', authenticate, redeemLimiter, async (req, res, next) => {
  try {
    if (!req.user.mfaEnabled) {
      throw new AppError('MFA must be enabled before redeeming packages', {
        statusCode: 403,
        errorCode: ERROR_CODES.MFA_REQUIRED,
      });
    }
    const result = await packageService.redeemPackage({
      qrRaw: req.body.qrPayload,
      user: req.user,
      latitude: Number(req.body.latitude),
      longitude: Number(req.body.longitude),
      ipAddress: req.ip,
      deviceId: resolveDeviceId(req),
    });
    if (String(result.packageId) !== String(req.params.id)) {
      throw new AppError('QR does not match package', { statusCode: 400, errorCode: ERROR_CODES.QR_INVALID });
    }
    return success(res, { message: 'Package redeemed', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

/**
 * Header-safe filename: strips path separators, control characters and quotes.
 * Never leaks storage paths, keys or other internal metadata.
 */
function safeDownloadName(name, fallback = 'document') {
  const base = String(name || '')
    .replace(/[\\/]/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f"']/g, '')
    .trim();
  return base.length > 0 ? base.slice(0, 120) : fallback;
}

async function assertMfaEnabled(req) {
  if (!req.user.mfaEnabled) {
    throw new AppError('MFA must be enabled before downloading a package', {
      statusCode: 403,
      errorCode: ERROR_CODES.MFA_REQUIRED,
    });
  }
}

async function sendAuthorizedDownload(req, res, result, disposition) {
  // The watermarked copy is named after the original, so the receiver's saved file
  // shows it is a personalized copy without changing the document type.
  const filename = safeDownloadName(result.deliveredFileName || result.originalName);
  res.setHeader('Content-Type', result.mimeType || 'application/octet-stream');
  res.setHeader('Content-Length', String(result.buffer.length));
  res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  // Watermark state is reported explicitly so an unsupported format is never
  // presented as a watermarked document. Neither header exposes content or secrets.
  res.setHeader(
    'X-CipherVault-Watermark',
    result.watermark?.applied ? 'applied' : `unsupported:${result.watermark?.format || 'unknown'}`
  );
  if (result.watermark?.applied) {
    res.setHeader('X-CipherVault-Watermark-Receiver', result.watermark.receiverUserId || '');
  }
  return res.status(200).send(result.buffer);
}

function resolveDisposition(req) {
  return req.query.disposition === 'inline' ? 'inline' : 'attachment';
}

/**
 * Opaque per-device identifier sent by the receiver client. It never grants access:
 * it only lets the backend recognize the device that already consumed a one-time
 * package, so that same device can still retrieve the document it is entitled to.
 */
function resolveDeviceId(req) {
  const raw = req.body.deviceId || req.get('x-receiver-device') || null;
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim();
  return /^[A-Za-z0-9._:-]{8,128}$/.test(value) ? value : null;
}

router.post('/access/download', authenticate, redeemLimiter, accessLocationRules, async (req, res, next) => {
  try {
    await assertMfaEnabled(req);
    const result = await packageService.downloadPackage({
      qrRaw: req.body.qrPayload,
      user: req.user,
      latitude: Number(req.body.latitude),
      longitude: Number(req.body.longitude),
      ipAddress: req.ip,
      deviceId: resolveDeviceId(req),
    });
    return await sendAuthorizedDownload(req, res, result, resolveDisposition(req));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/access/download', authenticate, redeemLimiter, deliveryLocationRules, async (req, res, next) => {
  try {
    await assertMfaEnabled(req);
    // Either the receiver scanned the QR payload, or they act from their own
    // authorized document list and the route's package id is authorized against
    // their User ID. Both paths run the same access chain server-side.
    const result = await packageService.downloadPackage({
      qrRaw: req.body.qrPayload || null,
      user: req.user,
      latitude: Number(req.body.latitude),
      longitude: Number(req.body.longitude),
      ipAddress: req.ip,
      deviceId: resolveDeviceId(req),
      expectedPackageId: req.params.id,
    });
    return await sendAuthorizedDownload(req, res, result, resolveDisposition(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Local AI source: verified plaintext as JSON text, for local indexing only.
 * Runs the same access chain as delivery and never returns a watermarked file.
 */
router.post('/access/ai-source', authenticate, redeemLimiter, accessLocationRules, async (req, res, next) => {
  try {
    await assertMfaEnabled(req);
    const result = await packageService.getAiSource({
      qrRaw: req.body.qrPayload,
      user: req.user,
      latitude: Number(req.body.latitude),
      longitude: Number(req.body.longitude),
      ipAddress: req.ip,
      deviceId: resolveDeviceId(req),
    });
    return success(res, { message: 'OK', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/access/ai-source', authenticate, redeemLimiter, deliveryLocationRules, async (req, res, next) => {
  try {
    await assertMfaEnabled(req);
    const result = await packageService.getAiSource({
      qrRaw: req.body.qrPayload || null,
      user: req.user,
      latitude: Number(req.body.latitude),
      longitude: Number(req.body.longitude),
      ipAddress: req.ip,
      deviceId: resolveDeviceId(req),
      expectedPackageId: req.params.id,
    });
    return success(res, { message: 'OK', data: result, requestId: req.requestId });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
