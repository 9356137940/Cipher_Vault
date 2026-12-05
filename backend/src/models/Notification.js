const mongoose = require('mongoose');

/**
 * In-app security notification for a package sender.
 * Contains no document content, keys, MFA secrets or decrypted data — only
 * identifiers, an event type, a human message and Access History linkage.
 */
const notificationSchema = new mongoose.Schema(
  {
    recipientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    packageId: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentPackage', default: null, index: true },
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'TransferEvent', default: null },
    type: {
      type: String,
      enum: [
        'ACCESS_GRANTED',
        'ACCESS_DENIED',
        'DOWNLOAD',
        'QR_EXPIRED',
        'ACCESS_REVOKED',
        'INTEGRITY_FAILURE',
        'GEOFENCE_FAILURE',
        'UNAUTHORIZED_RECEIVER',
        'SUSPICIOUS_ACCESS',
      ],
      required: true,
      index: true,
    },
    severity: { type: String, enum: ['info', 'warning', 'critical'], default: 'info' },
    title: { type: String, required: true, maxlength: 160 },
    message: { type: String, required: true, maxlength: 500 },
    documentName: { type: String, default: null, maxlength: 160 },
    actorUserId: { type: String, default: null },
    actorName: { type: String, default: null },
    actorEmail: { type: String, default: null },
    reason: { type: String, default: null },
    read: { type: Boolean, default: false, index: true },
    timestamp: { type: Date, default: Date.now, index: true },
  },
  { versionKey: false }
);

notificationSchema.index({ recipientId: 1, timestamp: -1 });

module.exports = mongoose.model('Notification', notificationSchema);
