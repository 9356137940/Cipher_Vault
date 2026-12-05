const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const QRCode = require('qrcode');
const DocumentPackage = require('../models/DocumentPackage');
const AccessPolicy = require('../models/AccessPolicy');
const config = require('../config');
const { encryptDocumentBuffer, writeEncryptedPayload, readEncryptedPayload, decryptDocumentPayload } = require('./cryptoService');
const { createQrToken, verifyQrToken, matchesTokenHash } = require('./qrTokenService');
const { validateAccessPolicy, markRedeemed, revokePackage, isExpired, nowUtc } = require('./accessPolicyService');
const { buildWatermarkPayload, applyWatermark } = require('./watermarkService');
const { recordAuthorizedAccessLocation } = require('./accessLocationService');
const { recordAudit } = require('./auditService');
const { AppError, ERROR_CODES } = require('../utils/errors');

const PRESET_MS = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
};

function resolveExpiresAt({ expiryPreset, customExpiresAt }) {
  if (expiryPreset && PRESET_MS[expiryPreset]) {
    return new Date(Date.now() + PRESET_MS[expiryPreset]);
  }
  if (customExpiresAt) {
    const dt = new Date(customExpiresAt);
    if (Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) {
      throw new AppError('Custom expiry must be a future UTC timestamp', {
        statusCode: 400,
        errorCode: ERROR_CODES.VALIDATION_ERROR,
      });
    }
    return dt;
  }
  throw new AppError('Expiry preset or customExpiresAt is required', {
    statusCode: 400,
    errorCode: ERROR_CODES.VALIDATION_ERROR,
  });
}

function effectiveStatus(pkg, policy) {
  if (!pkg) return 'INVALID';
  if (pkg.status === 'REVOKED' || policy?.status === 'REVOKED') return 'REVOKED';
  if (pkg.status === 'REDEEMED' || policy?.status === 'REDEEMED') return 'REDEEMED';
  if (pkg.status === 'INVALID' || policy?.status === 'INVALID') return 'INVALID';
  if (policy && isExpired(policy.expiresAt)) return 'EXPIRED';
  return 'ACTIVE';
}

/**
 * Resolves authorized receiver unique User IDs sent by the sender.
 * Only IDs that map to real registered users are accepted; name/email are never
 * used as an authorization key.
 */
async function resolveAllowedReceiverIds(input) {
  const raw = Array.isArray(input) ? input : [];
  const requested = [...new Set(raw.map((v) => String(v ?? '').trim()).filter(Boolean))];
  if (requested.length === 0) return [];

  const User = require('../models/User');
  const found = await User.find({ userId: { $in: requested } }).select('userId email').lean();
  const knownIds = new Set(found.map((u) => u.userId));

  const unknown = requested.filter((id) => !knownIds.has(id));
  if (unknown.length > 0) {
    throw new AppError('One or more authorized receiver User IDs do not exist', {
      statusCode: 400,
      errorCode: ERROR_CODES.VALIDATION_ERROR,
      details: [{ path: 'allowedReceiverIds', msg: `unknown User ID(s): ${unknown.join(', ')}` }],
    });
  }

  return requested.filter((id) => knownIds.has(id));
}

/**
 * Normalizes the sender's Location Limit choice into a server-side policy.
 *
 * When the limit is ON, a real centre and a sane radius are mandatory — an
 * unusable location is rejected outright rather than silently falling back to a
 * placeholder, so a package can never be created with a fabricated centre or a
 * radius that does not mean what the sender chose. When OFF, no location is
 * collected and the geofence fields are left null; the distance restriction is
 * simply not applied, and every other control still runs.
 */
function resolveLocationPolicy({ locationLimitEnabled, latitude, longitude, radiusMeters }) {
  const enabled = locationLimitEnabled !== false;

  if (!enabled) {
    const lat = latitude !== '' && latitude !== null && latitude !== undefined ? Number(latitude) : null;
    const lon = longitude !== '' && longitude !== null && longitude !== undefined ? Number(longitude) : null;
    let radius = radiusMeters !== '' && radiusMeters !== null && radiusMeters !== undefined ? Number(radiusMeters) : null;

    if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      if (!Number.isFinite(radius) || radius < 1 || radius > 100000) {
        radius = null;
      }
      return { locationLimitEnabled: false, latitude: lat, longitude: lon, radiusMeters: radius };
    }
    return { locationLimitEnabled: false, latitude: null, longitude: null, radiusMeters: null };
  }

  const lat = Number(latitude);
  const lon = Number(longitude);
  const radius = Number(radiusMeters);

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new AppError('A valid sender location is required when Location Limit is ON', {
      statusCode: 400,
      errorCode: ERROR_CODES.VALIDATION_ERROR,
      details: [{ path: 'latitude', msg: 'Sender location could not be determined' }],
    });
  }
  if (lat < -90 || lat > 90) {
    throw new AppError('Latitude must be between -90 and 90', {
      statusCode: 400,
      errorCode: ERROR_CODES.VALIDATION_ERROR,
      details: [{ path: 'latitude', msg: 'Latitude must be between -90 and 90' }],
    });
  }
  if (lon < -180 || lon > 180) {
    throw new AppError('Longitude must be between -180 and 180', {
      statusCode: 400,
      errorCode: ERROR_CODES.VALIDATION_ERROR,
      details: [{ path: 'longitude', msg: 'Longitude must be between -180 and 180' }],
    });
  }
  if (!Number.isFinite(radius) || radius <= 0) {
    throw new AppError('Allowed radius must be greater than zero', {
      statusCode: 400,
      errorCode: ERROR_CODES.VALIDATION_ERROR,
      details: [{ path: 'radiusMeters', msg: 'Radius must be greater than 0' }],
    });
  }
  if (radius > 100000) {
    throw new AppError('Allowed radius must not exceed 100 km', {
      statusCode: 400,
      errorCode: ERROR_CODES.VALIDATION_ERROR,
      details: [{ path: 'radiusMeters', msg: 'Radius must not exceed 100000 meters' }],
    });
  }

  return {
    locationLimitEnabled: true,
    latitude: lat,
    longitude: lon,
    radiusMeters: Math.round(radius),
  };
}

async function createPackage({
  sender,
  file,
  latitude,
  longitude,
  radiusMeters,
  locationLimitEnabled = true,
  expiryPreset,
  customExpiresAt,
  oneTimeUse = true,
  allowedReceiverIds = [],
  ipAddress,
}) {
  if (!file) {
    throw new AppError('Document file is required', {
      statusCode: 400,
      errorCode: ERROR_CODES.UPLOAD_INVALID,
    });
  }

  if (!config.storage.allowedMimeTypes.includes(file.mimetype)) {
    throw new AppError('Unsupported file type', {
      statusCode: 400,
      errorCode: ERROR_CODES.UPLOAD_INVALID,
    });
  }

  if (file.size > config.storage.maxUploadBytes) {
    throw new AppError('File exceeds maximum allowed size', {
      statusCode: 400,
      errorCode: ERROR_CODES.UPLOAD_INVALID,
    });
  }

  const expiresAt = resolveExpiresAt({ expiryPreset, customExpiresAt });
  const receiverUserIds = await resolveAllowedReceiverIds(allowedReceiverIds);
  const locationPolicy = resolveLocationPolicy({ locationLimitEnabled, latitude, longitude, radiusMeters });
  const packageId = new mongoose.Types.ObjectId();

  const encrypted = await encryptDocumentBuffer(file.buffer, {
    originalName: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
  });

  const location = await writeEncryptedPayload(packageId.toString(), encrypted.ciphertext);
  const { token, tokenHash } = createQrToken(packageId.toString());

  const pkg = await DocumentPackage.create({
    _id: packageId,
    senderId: sender._id,
    originalName: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
    encryptedPayloadLocation: location,
    wrappedKey: encrypted.wrappedKey,
    iv: encrypted.iv,
    authTag: encrypted.authTag,
    sha256: encrypted.sha256,
    hmac: encrypted.hmac,
    compressed: encrypted.compressed,
    status: 'ACTIVE',
    qrTokenHash: tokenHash,
  });

  const policy = await AccessPolicy.create({
    packageId: pkg._id,
    allowedReceiverIds: receiverUserIds,
    locationLimitEnabled: locationPolicy.locationLimitEnabled,
    latitude: locationPolicy.latitude,
    longitude: locationPolicy.longitude,
    radiusMeters: locationPolicy.radiusMeters,
    expiresAt,
    oneTimeUse: Boolean(oneTimeUse),
    status: 'ACTIVE',
  });

  pkg.accessPolicyId = policy._id;
  await pkg.save();

  await recordAudit({
    packageId: pkg._id,
    actorId: sender._id,
    eventType: 'DOCUMENT_CREATED',
    success: true,
    ipAddress,
    metadata: { expiresAt, oneTimeUse: Boolean(oneTimeUse), allowedReceiverIds: receiverUserIds },
  });

  // Records the sender's Location Limit decision. Coordinates are deliberately
  // reduced to booleans and the radius only — Access History is shared with the
  // sender's other events and does not need to restate the centre point.
  await recordAudit({
    packageId: pkg._id,
    actorId: sender._id,
    eventType: 'LOCATION_POLICY_CREATED',
    success: true,
    ipAddress,
    metadata: {
      locationLimitEnabled: locationPolicy.locationLimitEnabled,
      radiusMeters: locationPolicy.radiusMeters,
      hasSenderLocation: locationPolicy.locationLimitEnabled,
    },
  });

  return { pkg, policy, qrToken: token };
}

async function generateQrImage(qrToken) {
  const payload = JSON.stringify({ v: 1, t: qrToken });
  const dataUrl = await QRCode.toDataURL(payload, { errorCorrectionLevel: 'M', margin: 2, width: 400 });
  await recordAudit({
    eventType: 'QR_GENERATED',
    success: true,
    metadata: { tokenLength: qrToken.length },
  });
  return { payload, dataUrl };
}

async function getPackageForSender(packageId, senderId) {
  const pkg = await DocumentPackage.findById(packageId);
  if (!pkg || String(pkg.senderId) !== String(senderId)) {
    throw new AppError('Package not found', { statusCode: 404, errorCode: ERROR_CODES.NOT_FOUND });
  }
  const policy = await AccessPolicy.findOne({ packageId: pkg._id });
  return { pkg, policy, status: effectiveStatus(pkg, policy) };
}

async function listSenderPackages(senderId) {
  const packages = await DocumentPackage.find({ senderId }).sort({ createdAt: -1 }).lean();
  const policyIds = packages.map((p) => p._id);
  const policies = await AccessPolicy.find({ packageId: { $in: policyIds } }).lean();
  const byPkg = new Map(policies.map((p) => [String(p.packageId), p]));
  return packages.map((pkg) => {
    const policy = byPkg.get(String(pkg._id));
    return {
      id: pkg._id,
      originalName: pkg.originalName,
      mimeType: pkg.mimeType,
      size: pkg.size,
      status: effectiveStatus(pkg, policy),
      expiresAt: policy?.expiresAt || null,
      oneTimeUse: policy?.oneTimeUse ?? true,
      allowedReceiverIds: policy?.allowedReceiverIds ?? [],
      createdAt: pkg.createdAt,
      locationLimitEnabled: policy ? policy.locationLimitEnabled !== false : true,
      latitude: policy?.latitude,
      longitude: policy?.longitude,
      radiusMeters: policy?.radiusMeters,
    };
  });
}

function parseQrPayload(raw) {
  try {
    if (typeof raw === 'string' && raw.trim().startsWith('{')) {
      const parsed = JSON.parse(raw);
      if (parsed.t) return parsed.t;
    }
    return raw;
  } catch {
    return raw;
  }
}

async function resolvePackageFromQr(qrRaw) {
  const token = parseQrPayload(qrRaw);
  const payload = verifyQrToken(token);
  if (!payload) {
    throw new AppError('Invalid QR code', { statusCode: 400, errorCode: ERROR_CODES.QR_INVALID });
  }
  const pkg = await DocumentPackage.findById(payload.pkg);
  if (!pkg || !matchesTokenHash(token, pkg.qrTokenHash)) {
    throw new AppError('Invalid QR code', { statusCode: 400, errorCode: ERROR_CODES.QR_INVALID });
  }
  const policy = await AccessPolicy.findOne({ packageId: pkg._id });
  return { pkg, policy, token };
}

async function validateAccess({ qrRaw, user, latitude, longitude, ipAddress }) {
  let pkg;
  let policy;
  try {
    ({ pkg, policy } = await resolvePackageFromQr(qrRaw));
  } catch (err) {
    await recordAudit({
      actorId: user._id,
      eventType: 'QR_SCAN',
      success: false,
      reason: ERROR_CODES.QR_INVALID,
      ipAddress,
      location: { latitude, longitude },
    });
    throw err;
  }

  await recordAudit({
    packageId: pkg._id,
    actorId: user._id,
    eventType: 'QR_SCAN',
    success: true,
    ipAddress,
    location: { latitude, longitude },
  });

  await validateAccessPolicy({
    pkg,
    policy,
    latitude: Number(latitude),
    longitude: Number(longitude),
    actorId: user._id,
    ipAddress,
  });

  await recordAudit({
    packageId: pkg._id,
    actorId: user._id,
    eventType: 'ACCESS_GRANTED',
    success: true,
    ipAddress,
    location: { latitude: Number(latitude), longitude: Number(longitude) },
    metadata: {
      receiverUserId: user.userId,
      oneTimeUse: Boolean(policy.oneTimeUse),
      authorizedReceiverCount: (policy.allowedReceiverIds || []).length,
    },
  });

  return {
    packageId: pkg._id,
    status: effectiveStatus(pkg, policy),
    expiresAt: policy.expiresAt,
    originalName: pkg.originalName,
    mimeType: pkg.mimeType,
    integrityReady: true,
  };
}

/**
 * Integrity-verified decryption of an authorized package.
 * Never persists plaintext: the buffer exists only for the response.
 */
async function decryptAuthorizedPackage({ pkg, user, latitude, longitude, ipAddress }) {
  const ciphertext = await readEncryptedPayload(pkg.encryptedPayloadLocation);

  try {
    return await decryptDocumentPayload({
      ciphertext,
      wrappedKey: pkg.wrappedKey,
      iv: pkg.iv,
      authTag: pkg.authTag,
      sha256: pkg.sha256,
      hmac: pkg.hmac,
      originalName: pkg.originalName,
      mimeType: pkg.mimeType,
      size: pkg.size,
    });
  } catch (err) {
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: err.errorCode || 'DOCUMENT_DECRYPTION_FAILED',
      success: false,
      reason: err.errorCode || ERROR_CODES.DOCUMENT_DECRYPTION_FAILED,
      ipAddress,
      location: { latitude, longitude },
    });
    throw err;
  }
}

/**
 * Documents the caller is an authorized receiver for, resolved by the caller's
 * canonical User ID (the only authorization key in this system).
 *
 * The returned availability flags are UI hints derived from the same policy
 * fields the access chain uses. They are never a security decision: the delivery
 * endpoint re-runs authorization, expiry, geofence, revocation, one-time use and
 * integrity on every single request.
 */
async function listReceivedPackages(user) {
  const policies = await AccessPolicy.find({ allowedReceiverIds: user.userId }).sort({ createdAt: -1 }).lean();
  if (policies.length === 0) return [];

  const policyByPkg = new Map(policies.map((p) => [String(p.packageId), p]));
  const packages = await DocumentPackage.find({ _id: { $in: policies.map((p) => p.packageId) } })
    .sort({ createdAt: -1 })
    .lean();
  if (packages.length === 0) return [];

  const User = require('../models/User');
  const TransferEvent = require('../models/TransferEvent');
  const AiSession = require('../models/AiSession');

  const packageIds = packages.map((p) => p._id);
  const [senders, events, sessions] = await Promise.all([
    User.find({ _id: { $in: [...new Set(packages.map((p) => String(p.senderId)))] } })
      .select('name email userId')
      .lean(),
    TransferEvent.find({
      packageId: { $in: packageIds },
      actorId: user._id,
      eventType: { $in: ['DOCUMENT_DOWNLOAD', 'DOCUMENT_DECRYPTED', 'DOCUMENT_REACCESSED'] },
      success: true,
    })
      .select('packageId eventType timestamp')
      .sort({ timestamp: -1 })
      .lean(),
    AiSession.find({ packageId: { $in: packageIds }, receiverId: user._id }).lean(),
  ]);

  const senderById = new Map(senders.map((s) => [String(s._id), s]));
  const sessionByPkg = new Map(sessions.map((s) => [String(s.packageId), s]));

  return packages
    .map((pkg) => {
      const policy = policyByPkg.get(String(pkg._id));
      if (!policy) return null;
      const status = effectiveStatus(pkg, policy);
      const sender = senderById.get(String(pkg.senderId));
      const own = events.filter((e) => String(e.packageId) === String(pkg._id));
      const lastAccessedAt = own.length > 0 ? own[0].timestamp : null;
      const accessCount = own.filter((e) => e.eventType === 'DOCUMENT_DOWNLOAD').length;

      const revoked = status === 'REVOKED';
      const invalid = status === 'INVALID';
      const expired = status === 'EXPIRED';
      const consumedByAnotherReceiver = Boolean(
        policy.oneTimeUse &&
          (policy.usedAt || policy.redeemedAt) &&
          policy.redeemedByUserId &&
          policy.redeemedByUserId !== user.userId
      );
      const consumedByThisReceiver = Boolean(
        policy.oneTimeUse && (policy.usedAt || policy.redeemedAt) && policy.redeemedByUserId === user.userId
      );

      let blockedReason = null;
      if (invalid) blockedReason = ERROR_CODES.PACKAGE_INVALID_STATUS;
      else if (revoked) blockedReason = ERROR_CODES.PACKAGE_REVOKED;
      else if (expired) blockedReason = ERROR_CODES.QR_EXPIRED;
      else if (consumedByAnotherReceiver) blockedReason = ERROR_CODES.PACKAGE_ALREADY_REDEEMED;

      const aiSession = sessionByPkg.get(String(pkg._id));
      const aiStatus = aiSession ? aiSession.status : 'NOT_INDEXED';

      return {
        id: pkg._id,
        originalName: pkg.originalName,
        mimeType: pkg.mimeType,
        size: pkg.size,
        status,
        expiresAt: policy.expiresAt,
        oneTimeUse: Boolean(policy.oneTimeUse),
        latitude: policy.latitude,
        longitude: policy.longitude,
        radiusMeters: policy.radiusMeters,
        senderName: sender?.name || 'Unknown sender',
        senderEmail: sender?.email || null,
        senderUserId: sender?.userId || null,
        createdAt: pkg.createdAt,
        revokedAt: policy.revokedAt || null,
        redeemedAt: policy.redeemedAt || null,
        redeemedByYou: consumedByThisReceiver,
        lastAccessedAt,
        accessCount,
        aiStatus,
        aiLastUsedAt: aiSession?.lastUsedAt || null,
        canView: blockedReason === null,
        canDownload: blockedReason === null,
        canAskAi: blockedReason === null && aiStatus === 'ready',
        blockedReason,
      };
    })
    .filter(Boolean);
}

/**
 * Resolves a package for a receiver acting from their own document list, where no
 * QR token is presented. The QR token is deliberately never stored server-side, so
 * this path requires the caller's canonical User ID to be present in the policy
 * and audits the attempt exactly like the QR path.
 */
async function resolvePackageForReceiver({ packageId, user, latitude = null, longitude = null, ipAddress = null }) {
  const pkg = await DocumentPackage.findById(packageId);
  const policy = pkg ? await AccessPolicy.findOne({ packageId: pkg._id }) : null;
  const allowed = Boolean(policy && (policy.allowedReceiverIds || []).includes(user.userId));

  if (!pkg || !allowed) {
    await recordAudit({
      packageId: pkg ? pkg._id : null,
      actorId: user._id,
      eventType: 'UNAUTHORIZED_RECEIVER_ATTEMPT',
      success: false,
      reason: ERROR_CODES.ACCESS_RECEIVER_UNAUTHORIZED,
      ipAddress,
      location: { latitude, longitude },
      metadata: {
        surface: 'received_documents',
        attemptingUserId: user.userId,
        attemptingEmail: user.email,
      },
    });
    throw new AppError('Access denied: You are not an authorized receiver for this package', {
      statusCode: 403,
      errorCode: ERROR_CODES.ACCESS_RECEIVER_UNAUTHORIZED,
    });
  }

  return { pkg, policy };
}

/**
 * Full redemption order after auth:
 * token → expiry → geofence → one-time/revocation → integrity → decrypt
 */
async function redeemPackage({ qrRaw, user, latitude, longitude, ipAddress, deviceId = null }) {
  let pkg;
  let policy;
  try {
    ({ pkg, policy } = await resolvePackageFromQr(qrRaw));
  } catch (err) {
    await recordAudit({
      actorId: user._id,
      eventType: 'QR_SCAN',
      success: false,
      reason: err.errorCode || ERROR_CODES.QR_INVALID,
      ipAddress,
      location: { latitude, longitude },
    });
    throw err;
  }

  await recordAudit({
    packageId: pkg._id,
    actorId: user._id,
    eventType: 'QR_SCAN',
    success: true,
    ipAddress,
    location: { latitude, longitude },
  });

  const { reAccess, geofence } = await validateAccessPolicy({
    pkg,
    policy,
    latitude: Number(latitude),
    longitude: Number(longitude),
    actorId: user._id,
    ipAddress,
    user,
    deviceId,
  });

  let accessEventId = null;
  if (!reAccess) {
    const accessEvent = await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: 'ACCESS_GRANTED',
      success: true,
      ipAddress,
      location: { latitude: Number(latitude), longitude: Number(longitude) },
      metadata: {
        receiverUserId: user.userId,
        oneTimeUse: Boolean(policy.oneTimeUse),
        authorizedReceiverCount: (policy.allowedReceiverIds || []).length,
      },
    });
    accessEventId = accessEvent ? accessEvent._id : null;

    // Access Location Map: every field below is taken from the authorization that
    // already succeeded, and the distance comes from the same geofence measurement
    // `validateAccessPolicy` used to allow this access.
    await recordAuthorizedAccessLocation({
      pkg,
      policy,
      user,
      latitude: Number(latitude),
      longitude: Number(longitude),
      accessEventId,
      ipAddress,
    });
  } else if (geofence) {
    // Re-access by the same authorized receiver on the same device: refresh the
    // stored location so the sender's map reflects the most recent authorized use.
    await recordAuthorizedAccessLocation({
      pkg,
      policy,
      user,
      latitude: Number(latitude),
      longitude: Number(longitude),
      accessEventId,
      ipAddress,
    });
  }

  const plaintext = await decryptAuthorizedPackage({ pkg, user, latitude, longitude, ipAddress });

  if (!reAccess) {
    await markRedeemed(pkg, policy, { userId: user.userId, email: user.email, deviceId });
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: 'DOCUMENT_DECRYPTED',
      success: true,
      ipAddress,
      location: { latitude, longitude },
      metadata: { receiverUserId: user.userId, integrityVerified: true },
    });
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: 'PACKAGE_REDEEMED',
      success: true,
      ipAddress,
      location: { latitude, longitude },
    });
  } else {
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: 'DOCUMENT_REACCESSED',
      success: true,
      ipAddress,
      location: { latitude, longitude },
      metadata: { receiverUserId: user.userId, integrityVerified: true, via: 'same-receiver-device' },
    });
  }

  return {
    packageId: pkg._id,
    originalName: pkg.originalName,
    mimeType: pkg.mimeType,
    size: plaintext.length,
    contentBase64: plaintext.toString('base64'),
  };
}

/**
 * Authorized receiver document download.
 *
 * Runs the complete security chain again, independently of any earlier session:
 * QR validation → authorized receiver User ID → expiry → geofence → revocation →
 * one-time use → integrity verification → decryption. No plaintext is stored.
 *
 * Two entry points, both fully checked:
 *  - `qrRaw`: the receiver scanned the QR payload.
 *  - `packageId`: the receiver acts from their own authorized document list. The
 *    caller's User ID must be in the policy (`resolvePackageForReceiver`); the
 *    remaining chain below is identical.
 */
async function downloadPackage({
  qrRaw = null,
  user,
  latitude,
  longitude,
  ipAddress,
  deviceId = null,
  expectedPackageId = null,
}) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  let pkg = null;

  try {
    let policy;
    if (qrRaw) {
      try {
        ({ pkg, policy } = await resolvePackageFromQr(qrRaw));
      } catch (err) {
        await recordAudit({
          actorId: user._id,
          eventType: 'QR_SCAN',
          success: false,
          reason: err.errorCode || ERROR_CODES.QR_INVALID,
          ipAddress,
          location: { latitude: lat, longitude: lon },
        });
        throw err;
      }

      if (expectedPackageId && String(pkg._id) !== String(expectedPackageId)) {
        throw new AppError('QR does not match package', {
          statusCode: 400,
          errorCode: ERROR_CODES.QR_INVALID,
        });
      }

      await recordAudit({
        packageId: pkg._id,
        actorId: user._id,
        eventType: 'QR_SCAN',
        success: true,
        ipAddress,
        location: { latitude: lat, longitude: lon },
      });
    } else {
      if (!expectedPackageId) {
        throw new AppError('qrPayload or a package id is required', {
          statusCode: 400,
          errorCode: ERROR_CODES.VALIDATION_ERROR,
        });
      }
      // Audits and rejects unauthorized callers before any decryption.
      ({ pkg, policy } = await resolvePackageForReceiver({
        packageId: expectedPackageId,
        user,
        latitude: lat,
        longitude: lon,
        ipAddress,
      }));
    }

    const { reAccess } = await validateAccessPolicy({
      pkg,
      policy,
      latitude: lat,
      longitude: lon,
      actorId: user._id,
      ipAddress,
      user,
      deviceId,
    });

    // A watermarked delivery is a genuine authorized access, so the sender's map
    // records where it happened. Written only after validateAccessPolicy allowed it.
    await recordAuthorizedAccessLocation({
      pkg,
      policy,
      user,
      latitude: lat,
      longitude: lon,
      accessEventId: null,
      ipAddress,
    });

    const plaintext = await decryptAuthorizedPackage({ pkg, user, latitude: lat, longitude: lon, ipAddress });

    // Only now — after authorization, expiry, geofence, revocation, one-time use and
    // integrity verification have all passed — is a receiver-specific watermarked copy
    // produced. The stored encrypted original is never touched.
    const watermarkPayload = buildWatermarkPayload({
      user,
      now: nowUtc(),
      documentName: pkg.originalName,
    });
    const watermarked = await applyWatermark(plaintext, {
      mimeType: pkg.mimeType,
      originalName: pkg.originalName,
      payload: watermarkPayload,
    });

    // A successful delivery consumes the package exactly like redemption does,
    // unless this same receiver already consumed it on this same device.
    if (!reAccess) {
      await markRedeemed(pkg, policy, { userId: user.userId, email: user.email, deviceId });
    }

    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: 'DOCUMENT_DOWNLOAD',
      success: true,
      ipAddress,
      location: { latitude: lat, longitude: lon },
      metadata: {
        receiverUserId: user.userId,
        originalName: pkg.originalName,
        mimeType: pkg.mimeType,
        size: plaintext.length,
        deliveredSize: watermarked.buffer.length,
        oneTimeUse: Boolean(policy.oneTimeUse),
        integrityVerified: true,
        reAccess,
        watermarkApplied: watermarked.applied,
        watermarkFormat: watermarked.format,
      },
    });
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: 'DOCUMENT_DOWNLOAD_WATERMARKED',
      success: watermarked.applied,
      reason: watermarked.applied ? 'Dynamic watermark applied' : watermarked.reason,
      ipAddress,
      location: { latitude: lat, longitude: lon },
      metadata: {
        receiverUserId: user.userId,
        watermarkReceiverUserId: watermarkPayload.receiverUserId,
        watermarkApplied: watermarked.applied,
        watermarkFormat: watermarked.format,
        watermarkReason: watermarked.reason,
        watermarkGeneratedAt: watermarkPayload.generatedAt,
        originalName: pkg.originalName,
        deliveredFileName: watermarked.filename,
        deliveredSize: watermarked.buffer.length,
        via: 'download',
      },
    });
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: 'DOCUMENT_DECRYPTED',
      success: true,
      ipAddress,
      location: { latitude: lat, longitude: lon },
      metadata: { receiverUserId: user.userId, integrityVerified: true, via: 'download', reAccess },
    });
    // Keeps the existing Local AI gate (which requires a redemption event) working
    // for receivers whose delivery happened through the download endpoint.
    if (!reAccess) {
      await recordAudit({
        packageId: pkg._id,
        actorId: user._id,
        eventType: 'PACKAGE_REDEEMED',
        success: true,
        ipAddress,
        location: { latitude: lat, longitude: lon },
        metadata: { receiverUserId: user.userId, via: 'download' },
      });
    }

    // The Local AI pipeline indexes the verified plaintext, not the watermark layer,
    // so watermarking never pollutes the vector store.
    return {
      packageId: pkg._id,
      originalName: pkg.originalName,
      mimeType: watermarked.mimeType || pkg.mimeType,
      buffer: watermarked.buffer,
      deliveredFileName: watermarked.filename,
      watermark: {
        applied: watermarked.applied,
        format: watermarked.format,
        reason: watermarked.reason,
        receiverUserId: watermarkPayload.receiverUserId,
        generatedAt: watermarkPayload.generatedAt,
      },
    };
  } catch (err) {
    await recordAudit({
      packageId: pkg ? pkg._id : null,
      actorId: user._id,
      eventType: 'DOCUMENT_DOWNLOAD',
      success: false,
      reason: err.errorCode || ERROR_CODES.ACCESS_DENIED,
      ipAddress,
      location: { latitude: lat, longitude: lon },
      metadata: {
        receiverUserId: user.userId,
        attemptingUserId: user.userId,
        attemptingEmail: user.email,
        oneTimeUseViolation: err.errorCode === ERROR_CODES.PACKAGE_ALREADY_REDEEMED,
      },
    });
    throw err;
  }
}

/**
 * Verified plaintext for Local AI indexing only.
 *
 * Runs the same access chain as delivery (authorized receiver, expiry, geofence,
 * revocation, one-time use, integrity, decryption) but returns JSON text instead of
 * a watermarked file, so the vector store never contains watermark metadata. Nothing
 * is written to disk and no watermarked file is produced here.
 */
async function getAiSource({ qrRaw = null, user, latitude, longitude, ipAddress, deviceId = null, expectedPackageId = null }) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  let pkg = null;

  try {
    let policy;
    if (qrRaw) {
      ({ pkg, policy } = await resolvePackageFromQr(qrRaw));
      if (expectedPackageId && String(pkg._id) !== String(expectedPackageId)) {
        throw new AppError('QR does not match package', {
          statusCode: 400,
          errorCode: ERROR_CODES.QR_INVALID,
        });
      }
    } else {
      if (!expectedPackageId) {
        throw new AppError('qrPayload or a package id is required', {
          statusCode: 400,
          errorCode: ERROR_CODES.VALIDATION_ERROR,
        });
      }
      ({ pkg, policy } = await resolvePackageForReceiver({
        packageId: expectedPackageId,
        user,
        latitude: lat,
        longitude: lon,
        ipAddress,
      }));
    }

    await validateAccessPolicy({
      pkg,
      policy,
      latitude: lat,
      longitude: lon,
      actorId: user._id,
      ipAddress,
      user,
      deviceId,
    });

    const plaintext = await decryptAuthorizedPackage({ pkg, user, latitude: lat, longitude: lon, ipAddress });

    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: 'DOCUMENT_AI_SOURCE',
      success: true,
      ipAddress,
      location: { latitude: lat, longitude: lon },
      metadata: {
        receiverUserId: user.userId,
        integrityVerified: true,
        size: plaintext.length,
        purpose: 'local_ai_indexing',
      },
    });

    return {
      packageId: pkg._id,
      originalName: pkg.originalName,
      mimeType: pkg.mimeType,
      size: plaintext.length,
      contentBase64: plaintext.toString('base64'),
    };
  } catch (err) {
    await recordAudit({
      packageId: pkg ? pkg._id : null,
      actorId: user._id,
      eventType: 'DOCUMENT_AI_SOURCE',
      success: false,
      reason: err.errorCode || ERROR_CODES.ACCESS_DENIED,
      ipAddress,
      location: { latitude: lat, longitude: lon },
      metadata: {
        receiverUserId: user.userId,
        attemptingUserId: user.userId,
        attemptingEmail: user.email,
        purpose: 'local_ai_indexing',
      },
    });
    throw err;
  }
}

async function revokeSenderPackage(packageId, senderId, ipAddress) {
  const { pkg, policy } = await getPackageForSender(packageId, senderId);
  await revokePackage(pkg, policy, senderId, ipAddress);
  return { status: 'REVOKED' };
}

module.exports = {
  createPackage,
  resolveAllowedReceiverIds,
  generateQrImage,
  getPackageForSender,
  listSenderPackages,
  listReceivedPackages,
  resolvePackageForReceiver,
  validateAccess,
  redeemPackage,
  downloadPackage,
  getAiSource,
  revokeSenderPackage,
  resolvePackageFromQr,
  effectiveStatus,
  resolveExpiresAt,
  PRESET_MS,
};
