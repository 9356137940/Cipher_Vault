const Notification = require('../models/Notification');
const DocumentPackage = require('../models/DocumentPackage');
const User = require('../models/User');
const { ERROR_CODES } = require('../utils/errors');
const logger = require('../utils/logger');

/**
 * Maps an existing audit event to an in-app security notification for the
 * package sender. Reuses the audit/Access History architecture — no separate
 * event pipeline, no duplicate concepts.
 *
 * eventType → notification type:
 *   ACCESS_GRANTED                     → ACCESS_GRANTED
 *   DOCUMENT_DOWNLOAD (success)        → DOWNLOAD
 *   UNAUTHORIZED_RECEIVER_ATTEMPT      → UNAUTHORIZED_RECEIVER
 *   ACCESS_DENIED + ACCESS_REVOKED     → ACCESS_REVOKED
 *   ACCESS_DENIED + QR_EXPIRED         → QR_EXPIRED
 *   ACCESS_DENIED + ACCESS_LOCATION_*  → GEOFENCE_FAILURE
 *   INTEGRITY_VERIFICATION_FAILED      → INTEGRITY_FAILURE
 *   AI_ACCESS_DENIED                   → SUSPICIOUS_ACCESS
 *   PACKAGE_ALREADY_REDEEMED           → ACCESS_DENIED
 */
const EVENT_RULES = {
  ACCESS_GRANTED: { type: 'ACCESS_GRANTED', severity: 'info', title: 'Document accessed successfully' },
  DOCUMENT_DOWNLOAD: { type: 'DOWNLOAD', severity: 'info', title: 'Document downloaded' },
  UNAUTHORIZED_RECEIVER_ATTEMPT: {
    type: 'UNAUTHORIZED_RECEIVER',
    severity: 'critical',
    title: 'Unauthorized access attempt',
  },
  ACCESS_DENIED: { type: 'ACCESS_DENIED', severity: 'warning', title: 'Document access blocked' },
  PACKAGE_ALREADY_REDEEMED: {
    type: 'ACCESS_DENIED',
    severity: 'warning',
    title: 'Document access blocked',
  },
  AI_ACCESS_DENIED: { type: 'SUSPICIOUS_ACCESS', severity: 'warning', title: 'Local AI request blocked' },
  INTEGRITY_VERIFICATION_FAILED: {
    type: 'INTEGRITY_FAILURE',
    severity: 'critical',
    title: 'Integrity verification failed',
  },
  DECRYPTION_FAILED: { type: 'INTEGRITY_FAILURE', severity: 'critical', title: 'Integrity verification failed' },
  DOCUMENT_DECRYPTION_FAILED: {
    type: 'INTEGRITY_FAILURE',
    severity: 'critical',
    title: 'Integrity verification failed',
  },
};

const REASON_TYPES = {
  [ERROR_CODES.ACCESS_REVOKED]: { type: 'ACCESS_REVOKED', severity: 'critical', title: 'Revoked document access attempt' },
  [ERROR_CODES.PACKAGE_REVOKED]: { type: 'ACCESS_REVOKED', severity: 'critical', title: 'Revoked document access attempt' },
  [ERROR_CODES.QR_EXPIRED]: { type: 'QR_EXPIRED', severity: 'warning', title: 'QR access attempt blocked' },
  [ERROR_CODES.ACCESS_LOCATION_DENIED]: { type: 'GEOFENCE_FAILURE', severity: 'warning', title: 'Access blocked outside geofence' },
  [ERROR_CODES.GEOFENCE_DENIED]: { type: 'GEOFENCE_FAILURE', severity: 'warning', title: 'Access blocked outside geofence' },
  [ERROR_CODES.ACCESS_RECEIVER_UNAUTHORIZED]: {
    type: 'UNAUTHORIZED_RECEIVER',
    severity: 'critical',
    title: 'Unauthorized access attempt',
  },
  [ERROR_CODES.INTEGRITY_VERIFICATION_FAILED]: {
    type: 'INTEGRITY_FAILURE',
    severity: 'critical',
    title: 'Integrity verification failed',
  },
};

function hhmm(date) {
  return new Date(date).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function actorLabel(actor) {
  if (!actor) return 'Unknown user';
  if (actor.name) return actor.name;
  if (actor.email) return actor.email;
  return actor.userId || 'Unknown user';
}

function resolveRule(event) {
  if (event.success) {
    const rule = EVENT_RULES[event.eventType];
    if (rule) return rule;
    return null;
  }
  if (REASON_TYPES[event.reason]) return REASON_TYPES[event.reason];
  const rule = EVENT_RULES[event.eventType];
  return rule ? { ...rule, severity: 'warning' } : null;
}

/**
 * Creates a notification for the package sender when an audit event is relevant.
 * Never throws: a notification failure must not affect the access path.
 */
async function notifyFromAuditEvent(event) {
  try {
    if (!event || !event.packageId) return null;
    const rule = resolveRule(event);
    if (!rule) return null;

    const pkg = await DocumentPackage.findById(event.packageId).select('senderId originalName').lean();
    if (!pkg || !pkg.senderId) return null;
    if (String(pkg.senderId) === String(event.actorId)) return null; // sender's own action

    let actor = null;
    if (event.actorId) {
      actor = await User.findById(event.actorId).select('userId name email').lean();
    }
    const who = actorLabel(actor);
    const docName = pkg.originalName || 'Protected document';

    const title = actor
      ? `${rule.title}: ${who}`
      : `${rule.title}: ${docName}`;

    const message = actor
      ? `${rule.title}. User: ${who}${actor && actor.userId ? ` (${actor.userId})` : ''}. Document: ${docName}. Time: ${hhmm(event.timestamp)}.`
      : `${rule.title}. Document: ${docName}. Reason: ${event.reason || event.eventType}. Time: ${hhmm(event.timestamp)}.`;

    return await Notification.create({
      recipientId: pkg.senderId,
      packageId: pkg._id,
      eventId: event._id,
      type: rule.type,
      severity: rule.severity,
      title: title.slice(0, 160),
      message: message.slice(0, 500),
      documentName: docName,
      actorUserId: actor ? actor.userId : null,
      actorName: actor ? actor.name : null,
      actorEmail: actor ? actor.email : null,
      reason: event.reason || null,
      read: false,
      timestamp: event.timestamp || new Date(),
    });
  } catch (err) {
    logger.error('Failed to create security notification', {
      eventType: event && event.eventType,
      message: err.message,
    });
    return null;
  }
}

module.exports = { notifyFromAuditEvent };
