const TransferEvent = require('../models/TransferEvent');
const { notifyFromAuditEvent } = require('./notificationService');
const logger = require('../utils/logger');

/**
 * Audit events must never contain plaintext documents or secrets.
 * Returns the stored event so callers (and the notification pipeline) can link
 * back to the Access History entry.
 */
async function recordAudit({
  packageId = null,
  actorId = null,
  eventType,
  success,
  reason = null,
  ipAddress = null,
  location = null,
  metadata = {},
}) {
  try {
    const safeMetadata = { ...metadata };
    delete safeMetadata.plaintext;
    delete safeMetadata.document;
    delete safeMetadata.password;
    delete safeMetadata.token;
    delete safeMetadata.secret;
    delete safeMetadata.key;

    const event = await TransferEvent.create({
      packageId,
      actorId,
      eventType,
      success,
      reason,
      ipAddress,
      location,
      metadata: safeMetadata,
      timestamp: new Date(),
    });

    // Security notifications are derived from the Access History entry, so the
    // two can never drift apart.
    await notifyFromAuditEvent(event);

    return event;
  } catch (err) {
    logger.error('Failed to write audit event', { eventType, message: err.message });
    return null;
  }
}

module.exports = { recordAudit };
