const TransferEvent = require('../models/TransferEvent');
const DocumentPackage = require('../models/DocumentPackage');
const AccessPolicy = require('../models/AccessPolicy');
const User = require('../models/User');
const { haversineDistanceMeters } = require('./geofenceService');
const { recordAudit } = require('./auditService');
const { AppError, ERROR_CODES } = require('../utils/errors');

/**
 * Secure Access Location Map.
 *
 * This service is a *visualization and audit* layer only. It never makes an
 * authorization decision and never relaxes one: every access still has to pass
 * validateAccessPolicy() (authorized receiver → expiry → geofence → revocation →
 * one-time use). The only thing added here is recording where an already
 * authorized access happened, and reading that record back under an explicit,
 * backend-enforced audience.
 *
 * Distance is always computed by geofenceService.haversineDistanceMeters and the
 * radius is always read from AccessPolicy.radiusMeters, so the circle drawn on the
 * map is by construction the same number the security system enforces.
 */

/** Canonical location event. The map reads from this and nothing else. */
const LOCATION_EVENT = 'DOCUMENT_ACCESS_LOCATION_RECORDED';
/** Privacy denial: caller asked for a location record they are not entitled to. */
const LOCATION_FORBIDDEN_EVENT = 'DOCUMENT_ACCESS_LOCATION_DENIED';
/** Radius inspected in the UI. Written once per package+viewer, never per toggle. */
const RADIUS_VIEWED_EVENT = 'GEOFENCE_RADIUS_VIEWED';

/** ~1.1 m at the equator: finer than any geofence radius, but not raw precision. */
const COORDINATE_DECIMALS = 5;

function roundCoordinate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Number(value.toFixed(COORDINATE_DECIMALS));
}

/**
 * Validates a coordinate pair. Returns null when unusable so callers can render a
 * clear "location unavailable" state instead of a fabricated marker.
 */
function normalizeCoordinates(latitude, longitude) {
  if (latitude === null || latitude === undefined || longitude === null || longitude === undefined) return null;
  if (latitude === '' || longitude === '') return null;
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  // Treat (0, 0) as missing — empty/absent coordinates normalize to zero.
  if (lat === 0 && lon === 0) return null;
  return { latitude: roundCoordinate(lat), longitude: roundCoordinate(lon) };
}

/**
 * Records where an authorized receiver physically was when the backend granted
 * access. Called only after the full chain has already succeeded:
 * authentication → MFA → QR validation → authorized receiver → expiry →
 * revocation → geofence → integrity → decryption.
 *
 * `accessEvent` is the ACCESS_GRANTED audit entry; its id is stored so the map
 * record stays linked to the security record it came from.
 */
async function recordAuthorizedAccessLocation({
  pkg,
  policy,
  user,
  latitude,
  longitude,
  accessEventId = null,
  ipAddress = null,
}) {
  const receiver = normalizeCoordinates(latitude, longitude);
  // No usable receiver position means nothing to plot, so no record is invented.
  if (!receiver) return null;

  // With the Location Limit OFF the policy stores no centre and no radius. The
  // access still happened and the receiver's real position is still recorded, but
  // there is no distance and no radius to report — both stay null rather than
  // being derived from a centre that does not exist.
  const locationLimitEnabled = policy ? policy.locationLimitEnabled !== false : false;
  const sender = policy && locationLimitEnabled && Number.isFinite(policy.latitude) && Number.isFinite(policy.longitude)
    ? normalizeCoordinates(policy.latitude, policy.longitude)
    : null;

  // Same source of truth the geofence decision used, when there was one.
  const distanceMeters = sender
    ? haversineDistanceMeters(receiver.latitude, receiver.longitude, sender.latitude, sender.longitude)
    : null;

  const senderUser = await User.findById(pkg.senderId).select('userId').lean();

  return recordAudit({
    packageId: pkg._id,
    actorId: user._id,
    eventType: LOCATION_EVENT,
    success: true,
    reason: 'Authorized receiver accessed document',
    ipAddress,
    location: receiver,
    metadata: {
      // Package / parties
      packageId: String(pkg._id),
      documentName: pkg.originalName,
      senderUserId: senderUser ? senderUser.userId : null,
      receiverUserId: user.userId,
      // Location policy in force for this access
      locationLimitEnabled,
      // Sender location reference (the geofence centre) + enforced radius
      senderLatitude: sender ? sender.latitude : null,
      senderLongitude: sender ? sender.longitude : null,
      radiusMeters: sender ? policy.radiusMeters : null,
      // Measurement, from geofenceService
      distanceMeters: distanceMeters === null ? null : Math.round(distanceMeters),
      authorizationResult: 'AUTHORIZED',
      // Link back to the ACCESS_GRANTED security entry
      accessEventId: accessEventId ? String(accessEventId) : null,
    },
  });
}


async function resolveViewer({ pkg, policy, user }) {
  const isSender = String(pkg.senderId) === String(user._id);
  if (isSender) return 'SENDER';

  const allowList = (policy && policy.allowedReceiverIds) || [];
  if (allowList.includes(user.userId)) return 'AUTHORIZED_RECEIVER';

  const priorAccess = await TransferEvent.findOne({
    packageId: pkg._id,
    actorId: user._id,
    eventType: LOCATION_EVENT,
    success: true,
  })
    .select('_id')
    .lean();

  return priorAccess ? 'AUTHORIZED_RECEIVER' : null;
}


async function getAccessLocationView({ packageId, user, ipAddress = null }) {
  const pkg = await DocumentPackage.findById(packageId).select('senderId originalName status').lean();
  if (!pkg) {
    throw new AppError('Document package not found', {
      statusCode: 404,
      errorCode: ERROR_CODES.NOT_FOUND,
    });
  }

  const policy = await AccessPolicy.findOne({ packageId: pkg._id }).lean();
  const viewerRole = await resolveViewer({ pkg, policy, user });

  if (!viewerRole) {
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: LOCATION_FORBIDDEN_EVENT,
      success: false,
      reason: ERROR_CODES.ACCESS_LOCATION_FORBIDDEN,
      ipAddress,
      metadata: {
        attemptedByUserId: user.userId,
        documentName: pkg.originalName,
      },
    });
    throw new AppError('Access denied: you are not an authorized party for this document location', {
      statusCode: 403,
      errorCode: ERROR_CODES.ACCESS_LOCATION_FORBIDDEN,
    });
  }

  // Only the most recent authorized access is ever exposed — scoped to this receiver if receiver role
  const latestQuery = {
    packageId: pkg._id,
    eventType: LOCATION_EVENT,
    success: true,
  };
  if (viewerRole === 'AUTHORIZED_RECEIVER') {
    latestQuery.$or = [
      { actorId: user._id },
      { 'metadata.receiverUserId': user.userId },
    ];
  }
  const latest = await TransferEvent.findOne(latestQuery)
    .sort({ timestamp: -1 })
    .lean();

  const senderUser = await User.findById(pkg.senderId).select('userId name').lean();
  // Read from the policy only. A package created before this flag existed reads as
  // enabled, so legacy geofences keep being drawn and enforced.
  const locationLimitEnabled = policy ? policy.locationLimitEnabled !== false : false;
  // With the limit OFF the policy still holds the saved centre and radius — they
  // are simply not enforced. Returning them lets the map draw a reference circle
  // labelled "not enforced" instead of hiding the sender's own location.
  const senderLocation = policy
    ? normalizeCoordinates(policy.latitude, policy.longitude)
    : null;
  const receiverLocation = latest
    ? normalizeCoordinates(latest.location?.latitude, latest.location?.longitude)
    : null;

  // Radius inspected. Written at most once per package+viewer so toggling the
  // circle on and off cannot flood Access History.
  const alreadyViewed = await TransferEvent.exists({
    packageId: pkg._id,
    actorId: user._id,
    eventType: RADIUS_VIEWED_EVENT,
  });
  if (!alreadyViewed) {
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: RADIUS_VIEWED_EVENT,
      success: true,
      reason: 'Geofence radius inspected',
      ipAddress,
      metadata: {
        radiusMeters: locationLimitEnabled && policy ? policy.radiusMeters : null,
        locationLimitEnabled,
        viewerRole,
      },
    });
  }

  let distanceMeters = null;
  if (senderLocation && receiverLocation) {
    distanceMeters = Math.round(
      haversineDistanceMeters(
        receiverLocation.latitude,
        receiverLocation.longitude,
        senderLocation.latitude,
        senderLocation.longitude
      )
    );
  }

  return {
    packageId: String(pkg._id),
    documentName: pkg.originalName,
    packageStatus: pkg.status,
    viewerRole,
    sender: {
      userId: senderUser ? senderUser.userId : null,
      name: senderUser ? senderUser.name : null,
      location: senderLocation,
    },
    receiver: {
      userId: latest ? latest.metadata?.receiverUserId || null : null,
      location: receiverLocation,
      accessedAt: receiverLocation && latest ? latest.timestamp : null,
    },
    distanceMeters,
    // Always the policy value the server enforces, never a client-derived number.
    // Null while the Location Limit is OFF: no radius is enforced, so none is shown.
    radiusMeters: policy && locationLimitEnabled ? policy.radiusMeters : null,
    locationLimitEnabled,
    expiresAt: policy ? policy.expiresAt : null,
    state: receiverLocation ? 'ACCESS_RECORDED' : senderLocation ? 'AWAITING_ACCESS' : 'NO_LOCATION',
  };
}

/**
 * Builds the full authorized access-event history for one package.
 *
 * The sender sees every authorized access; an authorized receiver sees only their
 * own. A `receiverUserId` query filters to one event, which is what lets the sender
 * switch between multiple receivers on the same map. The filter is applied
 * server-side after authorization, so a receiver cannot enumerate other receivers
 * by guessing User IDs.
 *
 * This is a read of audit records only: it never makes an authorization decision
 * and never exposes a location record that the access chain did not already grant.
 */
async function getAccessLocationHistory({ packageId, user, receiverUserId = null, ipAddress = null }) {
  const pkg = await DocumentPackage.findById(packageId).select('senderId originalName status').lean();
  if (!pkg) {
    throw new AppError('Document package not found', {
      statusCode: 404,
      errorCode: ERROR_CODES.NOT_FOUND,
    });
  }

  const policy = await AccessPolicy.findOne({ packageId: pkg._id }).lean();
  const viewerRole = await resolveViewer({ pkg, policy, user });

  if (!viewerRole) {
    await recordAudit({
      packageId: pkg._id,
      actorId: user._id,
      eventType: LOCATION_FORBIDDEN_EVENT,
      success: false,
      reason: ERROR_CODES.ACCESS_LOCATION_FORBIDDEN,
      ipAddress,
      metadata: {
        attemptedByUserId: user.userId,
        documentName: pkg.originalName,
      },
    });
    throw new AppError('Access denied: you are not an authorized party for this document location', {
      statusCode: 403,
      errorCode: ERROR_CODES.ACCESS_LOCATION_FORBIDDEN,
    });
  }

  const locationLimitEnabled = policy ? policy.locationLimitEnabled !== false : false;
  const senderLocation = policy && locationLimitEnabled && Number.isFinite(policy.latitude) && Number.isFinite(policy.longitude)
    ? normalizeCoordinates(policy.latitude, policy.longitude)
    : null;

  // Every authorized location record for this package, newest first.
  const events = await TransferEvent.find({
    packageId: pkg._id,
    eventType: LOCATION_EVENT,
    success: true,
  })
    .sort({ timestamp: -1 })
    .lean();

  // A receiver may only ever see their own events. The filter is applied after
  // authorization so the list shape is identical for both roles.
  const visible = viewerRole === 'SENDER'
    ? events
    : events.filter((e) => String(e.metadata?.receiverUserId) === String(user.userId) || String(e.actorId) === String(user._id));

  const filtered = receiverUserId
    ? visible.filter((e) => String(e.metadata?.receiverUserId) === String(receiverUserId))
    : visible;

  // Resolve display names for every receiver that appears.
  const receiverUserIds = [...new Set(visible.map((e) => e.metadata?.receiverUserId).filter(Boolean))];
  const users = receiverUserIds.length
    ? await User.find({ userId: { $in: receiverUserIds } }).select('userId name').lean()
    : [];
  const byUserId = new Map(users.map((u) => [u.userId, u]));

  const senderUser = await User.findById(pkg.senderId).select('userId name').lean();

  const out = filtered.map((e) => {
    const receiver = byUserId.get(e.metadata?.receiverUserId) || null;
    const receiverLocation = normalizeCoordinates(e.location?.latitude, e.location?.longitude);
    let distanceMeters = null;
    if (senderLocation && receiverLocation) {
      distanceMeters = Math.round(
        haversineDistanceMeters(
          receiverLocation.latitude,
          receiverLocation.longitude,
          senderLocation.latitude,
          senderLocation.longitude
        )
      );
    }
    return {
      eventId: String(e._id),
      receiver: {
        userId: e.metadata?.receiverUserId || null,
        name: receiver ? receiver.name : null,
      },
      receiverUserId: e.metadata?.receiverUserId || null,
      receiverName: receiver ? receiver.name : null,
      receiverLocation,
      accessedAt: e.timestamp,
      distanceMeters,
      authorizationResult: e.metadata?.authorizationResult || 'AUTHORIZED',
      accessEventId: e.metadata?.accessEventId || null,
    };
  });

  const allReceivers = receiverUserIds.map((id) => ({
    userId: id,
    name: byUserId.get(id)?.name || id,
  }));

  return {
    packageId: String(pkg._id),
    documentName: pkg.originalName,
    packageStatus: pkg.status,
    viewerRole,
    sender: {
      userId: senderUser ? senderUser.userId : null,
      name: senderUser ? senderUser.name : null,
      location: senderLocation,
    },
    locationLimitEnabled,
    radiusMeters: policy && locationLimitEnabled ? policy.radiusMeters : null,
    events: out,
    allReceivers,
  };
}

module.exports = {
  LOCATION_EVENT,
  LOCATION_FORBIDDEN_EVENT,
  RADIUS_VIEWED_EVENT,
  normalizeCoordinates,
  roundCoordinate,
  recordAuthorizedAccessLocation,
  getAccessLocationView,
  getAccessLocationHistory,
};
