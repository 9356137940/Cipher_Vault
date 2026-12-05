const AccessPolicy = require('../models/AccessPolicy');
const DocumentPackage = require('../models/DocumentPackage');
const { isWithinGeofence } = require('./geofenceService');
const { AppError, ERROR_CODES } = require('../utils/errors');
const { recordAudit } = require('./auditService');

/**
 * Trusted server UTC time — never accept client-supplied "now".
 */
function nowUtc() {
  return new Date();
}

function isExpired(expiresAt, now = nowUtc()) {
  return now.getTime() >= new Date(expiresAt).getTime();
}

/**
 * Validates access policy in the documented security order after auth/token checks:
 * authorized receiver ID → expiry → location policy/geofence → revocation → one-time use.
 * QR possession alone never grants access: if the authenticated user's unique
 * User ID is absent from policy.allowedReceiverIds, access is denied before any
 * decryption or Local AI step is reachable.
 *
 * `deviceId` is the opaque per-device identifier the receiver client sends. It is
 * only used to recognize the device that already consumed a one-time package; it
 * never grants access on its own.
 *
 * Location Limit: the distance restriction is applied when the package policy has
 * `locationLimitEnabled === true`. It is read ONLY from the stored policy — no
 * request field, query parameter or body value can influence it, so a client
 * cannot widen or disable an existing restriction. Turning it off skips exactly
 * one step (the distance comparison); authentication, MFA, receiver identity,
 * expiry, revocation, one-time use, integrity and decryption all still run.
 *
 * Returns `{ policy, pkg, reAccess, geofence }` where `geofence` is the
 * `{ allowed, distanceMeters }` measurement from geofenceService (null when the
 * geofence was skipped). It is returned purely so callers can record/visualise the
 * same measurement that was enforced here; it is never re-evaluated downstream.
 */
async function validateAccessPolicy({
  pkg,
  policy,
  latitude,
  longitude,
  actorId,
  ipAddress,
  user = null,
  deviceId = null,
}) {
  if (!policy) {
    throw new AppError('Access policy not found', {
      statusCode: 404,
      errorCode: ERROR_CODES.NOT_FOUND,
    });
  }

  if (pkg.status === 'INVALID' || policy.status === 'INVALID') {
    throw new AppError('Package is invalid', {
      statusCode: 400,
      errorCode: ERROR_CODES.PACKAGE_INVALID_STATUS,
    });
  }

  // 1. Authorized receiver identity check (unique User ID only)
  if (policy.allowedReceiverIds && policy.allowedReceiverIds.length > 0) {
    const User = require('../models/User');
    let requestingUser = user;
    if (!requestingUser && actorId) {
      requestingUser = await User.findById(actorId);
    }

    const requestingUserId = requestingUser ? requestingUser.userId : null;
    const isAuthorized = Boolean(
      requestingUser && policy.allowedReceiverIds.includes(requestingUser.userId)
    );

    if (!isAuthorized) {
      await recordAudit({
        packageId: pkg._id,
        actorId: requestingUser ? requestingUser._id : actorId,
        eventType: 'UNAUTHORIZED_RECEIVER_ATTEMPT',
        success: false,
        reason: ERROR_CODES.ACCESS_RECEIVER_UNAUTHORIZED,
        ipAddress,
        location: { latitude, longitude },
        metadata: {
          attemptingUserId: requestingUserId,
          attemptingEmail: requestingUser ? requestingUser.email : null,
          allowedReceiverIds: policy.allowedReceiverIds,
        },
      });
      throw new AppError('Access denied: You are not an authorized receiver for this package', {
        statusCode: 403,
        errorCode: ERROR_CODES.ACCESS_RECEIVER_UNAUTHORIZED,
      });
    }
  }

  // 2. Expiry (server UTC)
  if (isExpired(policy.expiresAt)) {
    if (policy.status !== 'EXPIRED') {
      policy.status = 'EXPIRED';
      await policy.save();
    }
    if (pkg.status === 'ACTIVE') {
      pkg.status = 'EXPIRED';
      await pkg.save();
    }
    await recordAudit({
      packageId: pkg._id,
      actorId,
      eventType: 'QR_EXPIRED',
      success: false,
      reason: ERROR_CODES.QR_EXPIRED,
      ipAddress,
      location: { latitude, longitude },
      metadata: { expiresAt: policy.expiresAt },
    });
    throw new AppError('QR code has expired', {
      statusCode: 403,
      errorCode: ERROR_CODES.QR_EXPIRED,
    });
  }

  // 3. Location policy: distance is a restriction only while the stored policy
  //    says so. The flag comes from the policy document, never from the request.
  let geofence = null;
  const locationLimitEnabled = policy.locationLimitEnabled !== false;
  if (locationLimitEnabled) {
    if (typeof latitude !== 'number' || typeof longitude !== 'number'
      || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new AppError('Receiver location is required', {
        statusCode: 400,
        errorCode: ERROR_CODES.VALIDATION_ERROR,
      });
    }
    geofence = isWithinGeofence({
      latitude,
      longitude,
      centerLat: policy.latitude,
      centerLon: policy.longitude,
      radiusMeters: policy.radiusMeters,
    });
    if (!geofence.allowed) {
      await recordAudit({
        packageId: pkg._id,
        actorId,
        eventType: 'ACCESS_LOCATION_DENIED',
        success: false,
        reason: ERROR_CODES.ACCESS_LOCATION_DENIED,
        ipAddress,
        location: { latitude, longitude },
        // distanceMeters + radiusMeters are the exact pair the access-location map
        // renders, so the circle and the verdict can never disagree.
        metadata: {
          distanceMeters: Math.round(geofence.distanceMeters),
          radiusMeters: policy.radiusMeters,
          authorizationResult: 'DENIED_OUTSIDE_GEOFENCE',
        },
      });
      throw new AppError('Access denied for current location', {
        statusCode: 403,
        errorCode: ERROR_CODES.ACCESS_LOCATION_DENIED,
      });
    }
  }

  // 4. Revocation (emergency revoke blocks every later access attempt,
  //    including an already-issued QR held by a copied recipient)
  if (pkg.status === 'REVOKED' || policy.status === 'REVOKED' || policy.revokedAt) {
    await recordAudit({
      packageId: pkg._id,
      actorId,
      eventType: 'ACCESS_DENIED',
      success: false,
      reason: ERROR_CODES.ACCESS_REVOKED,
      ipAddress,
      location: { latitude, longitude },
      metadata: { revokedAt: policy.revokedAt || pkg.updatedAt || null, policyStatus: policy.status },
    });
    throw new AppError('Package has been revoked', {
      statusCode: 403,
      errorCode: ERROR_CODES.PACKAGE_REVOKED,
    });
  }

  // 5. One-time / redeemed
  if (policy.oneTimeUse && (policy.usedAt || policy.redeemedAt || pkg.status === 'REDEEMED' || policy.status === 'REDEEMED')) {
    // The one-time rule blocks a *second* recipient or a different device. The
    // device that already redeemed the package may still retrieve the document it
    // is entitled to (for example to save it after viewing it inline), and every
    // other check above has already passed for it.
    const redeemerUserId = policy.redeemedByUserId || null;
    const redeemerDeviceId = policy.redeemedByDeviceId || null;
    const requestingUserId = user ? user.userId : null;
    const sameReceiver = Boolean(requestingUserId && redeemerUserId === requestingUserId);
    const sameDevice = Boolean(deviceId && redeemerDeviceId && redeemerDeviceId === deviceId);
    const isSameRecipientDevice = sameReceiver && sameDevice;

    if (isSameRecipientDevice) {
      return { policy, pkg, reAccess: true, geofence };
    }

    await recordAudit({
      packageId: pkg._id,
      actorId,
      eventType: 'PACKAGE_ALREADY_REDEEMED',
      success: false,
      reason: ERROR_CODES.PACKAGE_ALREADY_REDEEMED,
      ipAddress,
      location: { latitude, longitude },
      metadata: {
        receiverUserId: requestingUserId,
        redeemedByUserId: redeemerUserId,
        sameReceiver,
        sameDevice,
      },
    });
    throw new AppError('Package has already been redeemed', {
      statusCode: 403,
      errorCode: ERROR_CODES.PACKAGE_ALREADY_REDEEMED,
    });
  }

  return { policy, pkg, reAccess: false, geofence };
}

async function markRedeemed(pkg, policy, redemption = {}) {
  const now = nowUtc();
  policy.usedAt = now;
  policy.redeemedAt = now;
  policy.status = 'REDEEMED';
  pkg.status = 'REDEEMED';
  if (redemption.userId) policy.redeemedByUserId = redemption.userId;
  if (redemption.email) policy.redeemedByEmail = redemption.email;
  if (redemption.deviceId) policy.redeemedByDeviceId = redemption.deviceId;
  await Promise.all([policy.save(), pkg.save()]);
}

async function revokePackage(pkg, policy, actorId, ipAddress) {
  const now = nowUtc();
  policy.revokedAt = now;
  policy.status = 'REVOKED';
  pkg.status = 'REVOKED';
  await Promise.all([policy.save(), pkg.save()]);
  await recordAudit({
    packageId: pkg._id,
    actorId,
    eventType: 'PACKAGE_REVOKED',
    success: true,
    reason: 'Sender revoked package',
    ipAddress,
  });
}

module.exports = {
  nowUtc,
  isExpired,
  validateAccessPolicy,
  markRedeemed,
  revokePackage,
};
