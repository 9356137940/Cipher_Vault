const mongoose = require('mongoose');

const accessPolicySchema = new mongoose.Schema(
  {
    packageId: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentPackage', required: true, unique: true },
    allowedReceiverIds: [{ type: String, trim: true }],
    // Location Limit. When true the receiver's position is a security restriction
    // for this package and latitude/longitude/radiusMeters below are mandatory.
    // Defaults to true so every policy created before this flag existed keeps
    // enforcing its geofence — turning the restriction off is always deliberate.
    locationLimitEnabled: { type: Boolean, default: true },
    // Only meaningful while locationLimitEnabled is true. Stored server-side only:
    // none of these values ever enter the QR token.
    latitude: {
      type: Number,
      default: null,
      min: -90,
      max: 90,
      required: function requiredWhenLocationLimited() {
        return this.locationLimitEnabled === true;
      },
    },
    longitude: {
      type: Number,
      default: null,
      min: -180,
      max: 180,
      required: function requiredWhenLocationLimited() {
        return this.locationLimitEnabled === true;
      },
    },
    radiusMeters: {
      type: Number,
      default: null,
      min: 1,
      max: 100000,
      required: function requiredWhenLocationLimited() {
        return this.locationLimitEnabled === true;
      },
    },
    expiresAt: { type: Date, required: true, index: true },
    oneTimeUse: { type: Boolean, default: true },
    usedAt: { type: Date, default: null },
    redeemedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    // One-time consumption is bound to the receiver identity and the device that
    // redeemed it, so the same authorized receiver can still save the document on
    // that device after a first view/download, while any other receiver or device
    // stays blocked.
    redeemedByUserId: { type: String, trim: true, default: null },
    redeemedByDeviceId: { type: String, trim: true, default: null },
    redeemedByEmail: { type: String, trim: true, default: null },
    maxAttempts: { type: Number, default: 20 },
    status: {
      type: String,
      enum: ['ACTIVE', 'EXPIRED', 'REDEEMED', 'REVOKED', 'INVALID'],
      default: 'ACTIVE',
      index: true,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('AccessPolicy', accessPolicySchema);
